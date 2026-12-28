import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Session, AgentEvent } from '@cindy/maker-core';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { pluginTaskRequests } from '../../localDb/schema.js';
import { createPluginTargetStore } from '../../maker-ipc/pluginTargetStore.js';
import { PluginTaskError } from '../../maker-ipc/pluginTaskError.js';
import { captureProductTurnFailureOwner, createDeferredProductTurnFailureGate, createProductTurnFailureFinalizer } from '../../maker-ipc/productTurnFailureOwner.js';

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner',
  getActiveDataOwnerPushStamp: () => ({ ownerGeneration: 1 }),
}));
import { PluginTargetSlot, type PluginTargetAdapter, type PluginTargetReceipt, type PluginTargetStore } from '../pluginTargetSlot.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { ensurePluginTaskApproval, pluginCapabilityApproval, PluginTaskApprovalGate } from '../taskCapability.js';
import { handlePluginTaskRequest } from '../taskSlot.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

const loadPipe = createGhostProductionCallbacks<{
  send(event: { sender: { id: number; isDestroyed(): boolean } }, payload: unknown): Promise<unknown>;
}>({ variables: ['executionPipe'], callbacks: { send: ['ipcMain.handle', 'ghost-pipe:send'] } });
const loadConsentPipe = createGhostProductionCallbacks<{
  send(event: { sender: { id: number; isDestroyed(): boolean } }, payload: unknown): Promise<unknown>;
}>({ functions: ['requestPluginTaskApproval'], variables: ['executionPipe', 'taskApprovalGate'],
  callbacks: { send: ['ipcMain.handle', 'ghost-pipe:send'] } });

const receipts = new Map<string, PluginTargetReceipt>();
const key = (pluginId: string, requestKey: string) => JSON.stringify([pluginId, requestKey]);
const store: PluginTargetStore = {
  get: async (pluginId, requestKey) => structuredClone(receipts.get(key(pluginId, requestKey))),
  getById: async id => structuredClone([...receipts.values()].find(row => row.id === id)),
  reserve: async receipt => {
    const identity = key(receipt.pluginId, receipt.requestKey);
    if (receipts.has(identity)) return false;
    receipts.set(identity, structuredClone(receipt));
    return true;
  },
  cancel: async (pluginId, requestKey) => {
    const identity = key(pluginId, requestKey);
    const receipt: PluginTargetReceipt = { ...(receipts.get(identity) ?? {
      id: 'cancelled', pluginId, requestKey, hash: null,
    }), status: 'cancelled' };
    receipts.set(identity, receipt);
    return structuredClone(receipt);
  },
  accept: async (id, delivery, worktreeBaseStaleReason) => {
    const receipt = [...receipts.values()].find(row => row.id === id)!;
    if (receipt.status !== 'cancelled') Object.assign(receipt, { status: 'accepted', delivery,
      ...(worktreeBaseStaleReason ? { worktreeBaseStaleReason } : {}) });
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('plugin target queries and delivery', () => {
  beforeEach(() => { receipts.clear(); });
  function fixture() {
    const slot = new PluginTargetSlot();
    const send = vi.fn<PluginTargetAdapter['send']>(async () => 'queue');
    const create = vi.fn<PluginTargetAdapter['create']>(async () => {});
    const withdraw = vi.fn<PluginTargetAdapter['withdraw']>(async () => {});
    const candidates = vi.fn<PluginTargetAdapter['candidates']>(async () => [
      { id: 'chosen', label: 'Chosen target', detail: '/workspace/example' },
    ]);
    const approvalRevision = vi.fn<PluginTargetAdapter['approvalRevision']>(() => 'approved-install');
    const assertCreatePermission = vi.fn();
    const assertProjectDispatch = vi.fn(async (_pluginId: string, _taskId: string) => {});
    slot.adapter = { store: () => store, approvalRevision, candidates, targetForSession: async () => ({ kind: 'task', id: 'chosen' }), session: async () => 'chosen', send, create, withdraw, assertCreatePermission, assertProjectDispatch };
    const guard = vi.fn();
    const call = (payload: unknown, plugin = 'plugin') => slot.handle(plugin, payload, guard);
    const request = { kind: 'send', target: { kind: 'task', id: 'chosen' },
      requestKey: 'send', text: 'context' };
    return { slot, call, request, send, create, withdraw, candidates, guard, approvalRevision, assertCreatePermission, assertProjectDispatch };
  }
  function delegatedFixture() {
    const f = fixture();
    const revision = vi.fn((): string | null => 'approved-install');
    const available = vi.fn(() => true);
    Object.assign(f.slot.adapter!, { delegationRevision: revision, delegationReviewAvailable: available });
    return { ...f, revision, available, request: { ...f.request, target: { kind: 'bot', id: 'chosen' },
      delegation: { task: 'Produce a report and return it through this plugin.' } } };
  }
  it.each([undefined, false, true])('acknowledges settled cancellation only on positive Host evidence: %s', async idle => {
    const f = fixture(); await f.call(f.request);
    if (idle !== undefined) f.slot.adapter!.deliverySettled = async () => idle;
    const result = await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
    expect(result).toMatchObject({ cancelled: true });
    if (idle === true) expect(result).toMatchObject({ settled: true, requestKey: f.request.requestKey, clientId: expect.stringMatching(/^plugin-target:/) });
    else expect(result).not.toHaveProperty('settled');
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'SUPERSEDED' });
  });
  it('queries only its own durable receipt and requires an exact terminal for natural settlement', async () => {
    const f = delegatedFixture();
    const sent = await f.call(f.request);
    expect(sent).toMatchObject({ executionId: expect.stringMatching(/^plugin-target:/), requestKey: 'send', target: f.request.target });
    const receipt = [...receipts.values()][0]!;
    const restarted = new PluginTargetSlot(); restarted.adapter = f.slot.adapter;
    const query = () => restarted.handle('plugin', { kind: 'get', requestKey: 'send' }, f.guard);
    expect(await query()).toMatchObject({ found:true, executionId:receipt.id, status:'accepted', settled:false });
    expect(await restarted.handle('other', {kind:'get',requestKey:'send'}, f.guard)).toEqual({found:false});
    receipt.terminal = { instanceId:'native',generation:2,outcome:'completed',outputMessageId:'reply' };
    expect(await query()).toMatchObject({ settled:true,result:{outcome:'completed',outputMessageId:'reply'} });
    expect(f.send).toHaveBeenCalledOnce();
  });
  function openReceiptDatabase() {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE plugin_task_requests (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL,
      operation TEXT NOT NULL, target_id TEXT NOT NULL, request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, payload TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(plugin_id, operation, target_id, request_key));`);
    return db;
  }
  it('persists only the original target receipt when recovery finally fails after a rebuild', async () => {
    const db = openReceiptDatabase();
    try {
      const durable = createPluginTargetStore({ drizzle: drizzle(db) } as unknown as DbClient, () => {});
      const f = delegatedFixture();
      f.slot.adapter!.store = () => durable;
      await f.call(f.request);
      await f.call({ ...f.request, requestKey: 'next' });
      const original = (await durable.get('plugin', 'send'))!;
      const session = { id: 'chosen', instanceId: 'failed-runtime', getTurnGeneration: () => 7 } as Session;
      const gate = createDeferredProductTurnFailureGate();
      const inputIds = [original.id];
      gate.defer(captureProductTurnFailureOwner(session, { type: 'error', data: { message: 'expired' } } as AgentEvent, undefined, inputIds));
      inputIds[0] = (await durable.get('plugin', 'next'))!.id;
      const replacement = { id: 'chosen', instanceId: 'replacement', getTurnGeneration: () => 0 } as Session;
      gate.rebindSession('chosen', replacement);
      const query = (requestKey = 'send') => f.call({ kind: 'get', requestKey });
      expect(await query()).toMatchObject({ settled: false });
      const writes: Promise<void>[] = [];
      const finalize = createProductTurnFailureFinalizer({
        gate, isCurrentOwner: owner => owner.session === replacement, commitActivity: () => {},
        settlePluginTasks: (id, execution, ids) => {
          for (const inputId of ids ?? []) writes.push(durable.settle(inputId, id, { ...execution, outcome: 'failed' }));
        },
        interrupt: async () => {},
      });
      let completion: Promise<void> | undefined;
      const fail = () => gate.settle('chosen', owner => owner.session === replacement,
        owner => { completion = finalize('chosen', owner); });
      expect(fail()).toBe(true);
      await completion;
      await Promise.all(writes);
      expect(fail()).toBe(false);
      const restarted = new PluginTargetSlot();
      restarted.adapter = { ...f.slot.adapter!, store: () => createPluginTargetStore({ drizzle: drizzle(db) } as unknown as DbClient, () => {}) };
      expect(await restarted.handle('plugin', { kind: 'get', requestKey: 'send' }, f.guard)).toMatchObject({
        settled: true, result: { outcome: 'failed', instanceId: 'failed-runtime', generation: 7 },
      });
      expect(await query('next')).toMatchObject({ settled: false });
      expect(writes).toHaveLength(1);
    } finally { db.close(); }
  });
  it('never declares settled while the delivery transaction is still in flight', async () => {
    const f = fixture(); const wait = deferred<void>(); const entered = deferred<void>();
    f.send.mockImplementation(async () => { entered.resolve(); await wait.promise; return 'queue'; });
    f.slot.adapter!.deliverySettled = async () => true;
    const sending = f.call(f.request); const failure = expect(sending).rejects.toMatchObject({ code: 'SUPERSEDED' });
    await entered.promise;
    expect(await f.call({ kind: 'cancel', requestKey: f.request.requestKey })).not.toHaveProperty('settled');
    wait.resolve(); await failure;
    expect(await f.call({ kind: 'cancel', requestKey: f.request.requestKey })).toMatchObject({ settled: true });
  });
  it('records scope once, replays identically, and rejects changed scope for the same key', async () => {
    const f = delegatedFixture();
    await f.call(f.request); await f.call(f.request);
    expect(f.send).toHaveBeenCalledOnce();
    expect([...receipts.values()][0]).toMatchObject({ target: { kind: 'bot', id: 'chosen' },
      pluginId: 'plugin', requestKey: 'send', approvalRevision: 'approved-install',
      delegation: { version: 1, task: f.request.delegation.task }, status: 'accepted' });
    await expect(f.call({ ...f.request, delegation: { task: 'Publish elsewhere' } }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(f.call({ ...f.request, delegation: undefined }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  });
  it('keeps old sends usable while reporting the missing review hookup', async () => {
    const f = fixture();
    expect(await f.call({ kind: 'capabilities' })).toMatchObject({ delegation: { version: 1, execution: false } });
    await expect(f.call({ ...f.request, target: { kind: 'bot', id: 'chosen' }, delegation: { task: 'Do work' } }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(receipts.size).toBe(0);
    await expect(f.call(f.request)).resolves.toMatchObject({ accepted: true });
  });
  it.each([null, 'changed-install'])('rejects unapproved or mismatched delegation revision %s', async revision => {
    const f = delegatedFixture(); f.revision.mockReturnValue(revision);
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(receipts.size).toBe(0); expect(f.send).not.toHaveBeenCalled();
  });
  it.each([
    { delegation: null }, { delegation: { task: '' } }, { delegation: { task: 'x'.repeat(8001) } },
    { delegation: { task: 'x', ownerVerified: true } }, { delivery: 'steer' },
    { target: { kind: 'task', id: 'chosen' } }, { target: { kind: 'project', id: 'chosen' } },
  ])('rejects invalid delegation before reserving or delivering: %j', async change => {
    const f = delegatedFixture();
    await expect(f.call({ ...f.request, ...change })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(receipts.size).toBe(0); expect(f.send).not.toHaveBeenCalled();
  });
  it('pins the grant across asynchronous target resolution', async () => {
    const f = delegatedFixture();
    f.candidates.mockImplementationOnce(async () => { f.revision.mockReturnValue('replacement'); return [{ id: 'chosen', label: 'Bot', detail: '' }]; });
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(receipts.size).toBe(0); expect(f.send).not.toHaveBeenCalled();
  });
  it.each(['revoked', 'cancelled', 'unavailable', 'replacement'] as const)('rejects restored scoped input after %s', async change => {
    const f = delegatedFixture(); await f.call(f.request);
    const receipt = [...receipts.values()][0]!;
    if (change === 'revoked') f.revision.mockReturnValue(null);
    if (change === 'replacement') f.revision.mockReturnValue('replacement');
    if (change === 'cancelled') await f.call({ kind: 'cancel', requestKey: 'send' });
    if (change === 'unavailable') f.available.mockReturnValue(false);
    await expect(f.slot.assertQueuedDelivery('chosen', receipt.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
  it('never resends an uncertain or cancelled delegated request', async () => {
    const f = delegatedFixture();
    f.send.mockRejectedValueOnce(new Error('ack lost'));
    await expect(f.call(f.request)).rejects.toThrow('ack lost');
    const recovered = new PluginTargetSlot(); recovered.adapter = f.slot.adapter;
    await expect(recovered.handle('plugin', f.request, f.guard)).rejects.toMatchObject({ code: 'DELIVERY_UNCERTAIN' });
    await recovered.handle('plugin', { kind: 'cancel', requestKey: 'send' }, f.guard);
    await expect(recovered.handle('plugin', f.request, f.guard)).rejects.toMatchObject({ code: 'SUPERSEDED' });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each([{ version: 2, task: 'Work' }, { version: 1, task: '' }])('rejects an unsupported stored scope %j', async delegation => {
    const f = delegatedFixture(); await f.call(f.request);
    const receipt = [...receipts.values()][0]!;
    Object.assign(receipt, { delegation });
    await expect(f.slot.assertQueuedDelivery('chosen', receipt.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
  it('freezes scope before asynchronous input preparation', async () => {
    const f = delegatedFixture(); const original = f.request.delegation.task;
    f.candidates.mockImplementationOnce(async () => { f.request.delegation.task = 'Unregistered replacement'; return [{ id: 'chosen', label: 'Bot', detail: '' }]; });
    await f.call(f.request);
    expect([...receipts.values()][0]?.delegation?.task).toBe(original);
  });
  it('forwards project creation permission once and includes it in request identity', async () => {
    const f = fixture();
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, permissionMode: 'bypassPermissions' };
    await f.call(request);
    await f.call(request);
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.create.mock.calls[0]?.[7]).toBe('bypassPermissions');
    expect(f.send).toHaveBeenCalledOnce();
    await expect(f.call({ ...request, permissionMode: 'auto' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  });
  it.each([
    { useWorktree: 'yes' }, { useWorktree: 1 }, { baseRef: 1 }, { baseRef: null },
    { useWorktree: true, baseRef: '' }, { useWorktree: true, baseRef: '   ' },
    { useWorktree: true, baseRef: '-bad' }, { useWorktree: true, baseRef: 'bad\0ref' },
    { useWorktree: true, baseRef: 'x'.repeat(1025) },
    { baseRef: 'main' }, { useWorktree: false, baseRef: 'main' },
  ])('rejects invalid worktree parameters %j before reserving a project request', async params => {
    const f = fixture();
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, ...params };
    await expect(f.call(request)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(receipts.size).toBe(0);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it.each([
    { target: { kind: 'task', id: 'chosen' }, useWorktree: true },
    { target: { kind: 'bot', id: 'chosen' }, useWorktree: true },
    { target: { kind: 'task', id: 'chosen' }, baseRef: 'main' },
    { target: { kind: 'bot', id: 'chosen' }, baseRef: 'main' },
  ])('rejects worktree options for non-project targets %j before delivery', async change => {
    const f = fixture();
    await expect(f.call({ ...f.request, ...change })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(receipts.size).toBe(0);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('forwards normalized worktree options once and rejects changed worktree parameters on replay', async () => {
    const f = fixture();
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, title: 'Worktree task',
      useWorktree: true, baseRef: '  feature/base  ' };
    await f.call(request);
    await f.call(request);
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.create.mock.calls[0]?.[8]).toEqual({ useWorktree: true, baseRef: 'feature/base' });
    expect(f.send).toHaveBeenCalledOnce();
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    expect(await restarted.handle('plugin', structuredClone(request), f.guard)).toMatchObject({ accepted: true });
    await expect(f.call({ ...request, baseRef: 'other' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(f.call({ ...request, baseRef: undefined }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(f.call({ ...request, useWorktree: false, baseRef: undefined }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(f.call({ ...request, baseRef: 'feature/other' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each([
    ['not-on-remote', 'not-on-remote'],
    ['fetch-failed', 'fetch-failed'],
    [undefined, undefined],
    ['unexpected diagnostic', undefined],
  ])('preserves only public worktree reasons through the target pipe and SQLite replay: %s', async (reason, expected) => {
    const db = openReceiptDatabase();
    try {
      const f = fixture();
      const client = { drizzle: drizzle(db) } as unknown as DbClient;
      f.slot.adapter!.store = () => createPluginTargetStore(client, f.guard);
      if (reason) f.create.mockResolvedValueOnce({ staleBaseReason: reason });
      const { send } = loadPipe({
        ghostIdForLogicWebContents: () => 'plugin', requireGhostAvailableForActiveSession: () => {},
        getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
        findGhostForInstanceId: () => ({ manifest: { agent: { targets: true } } }),
        handlePluginTaskRequest: async () => ({ ok: true }), pluginTaskHandler: null,
        requestPluginTaskApproval: async () => true, pluginTargetAuthorizationRevision: f.approvalRevision,
        pluginTargetSlot: f.slot,
      });
      const request = { ...f.request, type: 'targets-request', target: { kind: 'project', id: 'chosen' },
        useWorktree: true, baseRef: 'origin/topic' };
      const sent = await send({ sender: { id: 1, isDestroyed: () => false } }, request);
      const receipt = await f.slot.adapter!.store().get('plugin', request.requestKey);
      const data = { taskId: receipt!.taskId, accepted: true, delivery: 'queue',
        ...(expected ? { worktreeBaseStaleReason: expected } : {}) };
      expect(sent).toStrictEqual({ ok: true, data });
      const restarted = new PluginTargetSlot();
      restarted.adapter = f.slot.adapter;
      expect(await restarted.handle('plugin', request, f.guard)).toStrictEqual(data);
      const query = await restarted.handle('plugin', { kind: 'get', requestKey: request.requestKey }, f.guard);
      expect(query).toMatchObject({ taskId: data.taskId, status: 'accepted', delivery: 'queue' });
      if (expected) expect(query).toHaveProperty('worktreeBaseStaleReason', expected);
      else expect(query).not.toHaveProperty('worktreeBaseStaleReason');
      expect(receipt!.worktreeBaseStaleReason).toBe(expected);
      expect(f.create).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });
  it('keeps the legacy request identity when worktree options are absent or false', async () => {
    const request = { ...fixture().request, target: { kind: 'project', id: 'chosen' } };
    const first = fixture();
    await first.call(request);
    const hash = [...receipts.values()][0]!.hash;
    expect(first.create.mock.calls[0]).toHaveLength(6);
    receipts.clear();
    const second = fixture();
    await second.call({ ...request, useWorktree: false });
    expect([...receipts.values()][0]!.hash).toBe(hash);
    expect(second.create).toHaveBeenCalledOnce();
  });
  it('rejects permission changes for existing targets and unsupported modes before delivery', async () => {
    const f = fixture();
    for (const kind of ['task', 'bot']) {
      await expect(f.call({ ...f.request, target: { kind, id: 'chosen' }, permissionMode: 'ask' }))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    for (const permissionMode of ['acceptEdits', 'plan', null, 1]) {
      await expect(f.call({ ...f.request, target: { kind: 'project', id: 'chosen' }, permissionMode }))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(receipts.size).toBe(0);
  });
  it('does not consume the target request key when the creation permission is denied', async () => {
    const f = fixture();
    f.assertCreatePermission.mockImplementationOnce(() => { throw Object.assign(new Error('Not authorized'), { code: 'PERMISSION_DENIED' }); });
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, permissionMode: 'auto' };
    await expect(f.call(request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(receipts.size).toBe(0);
    expect(f.create).not.toHaveBeenCalled();
    await expect(f.call(request)).resolves.toMatchObject({ accepted: true });
  });
  it('rejects a project input when its permission is lowered after task creation', async () => {
    const f = fixture();
    f.assertProjectDispatch.mockImplementation(async () => {
      const code = f.create.mock.calls.length ? 'PERMISSION_DENIED' : 'TASK_NOT_FOUND';
      throw Object.assign(new Error(code), { code });
    });
    await expect(f.call({ ...f.request, target: { kind: 'project', id: 'chosen' }, permissionMode: 'bypassPermissions' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
    expect([...receipts.values()][0]?.status).toBe('pending');
  });
  it.each(['live', 'restored'] as const)('rechecks project permission before accepting a %s queued input', async phase => {
    const f = fixture();
    await f.call({ ...f.request, target: { kind: 'project', id: 'chosen' }, permissionMode: 'bypassPermissions' });
    f.assertProjectDispatch.mockRejectedValue(Object.assign(new Error('Permission lowered'), { code: 'PERMISSION_DENIED' }));
    const [, taskId, clientId, , , validateTarget] = f.send.mock.calls[0]!;
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    await expect(phase === 'live' ? validateTarget() : restarted.assertQueuedDelivery(taskId, clientId))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each(['task', 'bot'] as const)('keeps the recipient permission policy for an existing %s', async kind => {
    const f = fixture();
    f.assertProjectDispatch.mockRejectedValue(Object.assign(new Error('Plugin permission denied'), { code: 'PERMISSION_DENIED' }));
    await expect(f.call({ ...f.request, target: { kind, id: 'chosen' } })).resolves.toMatchObject({ accepted: true });
    const [, taskId, clientId] = f.send.mock.calls[0]!;
    await expect(f.slot.assertQueuedDelivery(taskId, clientId)).resolves.toBeUndefined();
    expect(f.assertProjectDispatch).not.toHaveBeenCalled();
  });
  it.each(['approval', 'cancelled'] as const)('rechecks the receipt when %s changes during project policy validation', async change => {
    const f = fixture();
    await f.call({ ...f.request, target: { kind: 'project', id: 'chosen' }, permissionMode: 'bypassPermissions' });
    f.assertProjectDispatch.mockImplementationOnce(async () => {
      if (change === 'approval') f.approvalRevision.mockReturnValue('replacement-install');
      else await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
    });
    const [, taskId, clientId] = f.send.mock.calls[0]!;
    await expect(f.slot.assertQueuedDelivery(taskId, clientId)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
  it('delivers independent context once and rejects changed context on receipt replay', async () => {
    const f = fixture();
    const request = { ...f.request, text: 'Look here', context: 'Window contents' };
    await f.call(request);
    await f.call(request);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]?.[3]).toBe('Look here');
    expect(f.send.mock.calls[0]?.[8]).toEqual({ context: 'Window contents' });
    await expect(f.call({ ...request, context: 'Another window' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  });
  it('names new project tasks from instructions without reference material and never renames existing targets', async () => {
    const f = fixture();
    const schedule = vi.fn();
    f.slot.adapter!.scheduleAutoTitle = schedule;
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, autoTitle: true,
      text: 'Release this project', context: 'Capture metadata. '.repeat(30) };
    await f.call(request);
    await f.call(request);
    expect(f.create.mock.calls[0]?.[6]).toBe(true);
    expect(schedule).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith('plugin', expect.any(String), request.text, request.text);
    expect(f.send.mock.calls[0]?.[8]).toEqual({ context: request.context });
    for (const targetKind of ['task', 'bot']) {
      await expect(f.call({ ...request, requestKey: targetKind, target: { kind: targetKind, id: 'chosen' } }))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
  });
  it.each([
    ['INVALID_INVOCATION', 'INVALID_INVOCATION'],
    ['UNSUPPORTED_CAPABILITY', 'UNSUPPORTED_CAPABILITY'],
    ['TASK_BUSY', 'TASK_BUSY'],
    ['WORKTREE_UNAVAILABLE', 'WORKTREE_UNAVAILABLE'],
    ['private adapter failure', 'HOST_NOT_READY'],
  ])('preserves the public target error boundary for %s', async (cause, expected) => {
    const f = fixture();
    f.slot.adapter!.prepareInvocation = () => { throw Object.assign(new Error(cause), { code: cause }); };
    const { send } = loadPipe({
      ghostIdForLogicWebContents: () => 'plugin',
      requireGhostAvailableForActiveSession: () => {},
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      findGhostForInstanceId: () => ({ manifest: { agent: { targets: true } } }),
      handlePluginTaskRequest: async () => ({ ok: true }),
      pluginTaskHandler: null,
      requestPluginTaskApproval: async () => true,
      pluginTargetAuthorizationRevision: f.approvalRevision,
      pluginTargetSlot: f.slot,
    });
    const result = await send({ sender: { id: 1, isDestroyed: () => false } }, {
      ...f.request, type: 'targets-request', invocationId: 'invalid-parent',
    });
    expect(result).toEqual({
      ok: false, error: { code: expected, message: expected, retryable: expected === 'TASK_BUSY' },
    });
    expect(f.send).not.toHaveBeenCalled();
    expect(receipts.size).toBe(0);
  });
  it.each([
    'Could not refresh the worktree base "origin/topic": not-on-remote',
    'Could not refresh the worktree base "origin/topic": fetch-failed',
  ])('returns the specific worktree failure reason through the target pipe: %s', async message => {
    const f = fixture();
    f.create.mockRejectedValueOnce(new PluginTaskError('WORKTREE_UNAVAILABLE', message));
    const { send } = loadPipe({
      ghostIdForLogicWebContents: () => 'plugin',
      requireGhostAvailableForActiveSession: () => {},
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      findGhostForInstanceId: () => ({ manifest: { agent: { targets: true } } }),
      handlePluginTaskRequest: async () => ({ ok: true }),
      pluginTaskHandler: null,
      requestPluginTaskApproval: async () => true,
      pluginTargetAuthorizationRevision: f.approvalRevision,
      pluginTargetSlot: f.slot,
    });
    const result = await send({ sender: { id: 1, isDestroyed: () => false } }, {
      ...f.request, type: 'targets-request', target: { kind: 'project', id: 'chosen' },
      useWorktree: true, baseRef: 'origin/topic',
    });
    expect(result).toEqual({
      ok: false, error: { code: 'WORKTREE_UNAVAILABLE', message, retryable: false },
    });
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('does not expose messages for unrecognized target failure codes', async () => {
    const f = fixture();
    f.slot.adapter!.prepareInvocation = () => {
      throw Object.assign(new Error('internal diagnostic detail'), { code: 'INTERNAL_FAILURE' });
    };
    const { send } = loadPipe({
      ghostIdForLogicWebContents: () => 'plugin',
      requireGhostAvailableForActiveSession: () => {},
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      findGhostForInstanceId: () => ({ manifest: { agent: { targets: true } } }),
      handlePluginTaskRequest: async () => ({ ok: true }),
      pluginTaskHandler: null,
      requestPluginTaskApproval: async () => true,
      pluginTargetAuthorizationRevision: f.approvalRevision,
      pluginTargetSlot: f.slot,
    });
    const result = await send({ sender: { id: 1, isDestroyed: () => false } }, {
      ...f.request, type: 'targets-request', invocationId: 'invalid-parent',
    });
    expect(result).toEqual({
      ok: false, error: { code: 'HOST_NOT_READY', message: 'HOST_NOT_READY', retryable: false },
    });
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects unavailable delegation at the public pipe before any capability prompt', async () => {
    const f = fixture();
    const approval = vi.fn(async () => true);
    const tasks = vi.fn(async () => ({ ok: true }));
    const { send } = loadPipe({
      ghostIdForLogicWebContents: () => 'plugin', requireGhostAvailableForActiveSession: () => {},
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      findGhostForInstanceId: () => ({ manifest: { agent: { targets: true } } }),
      handlePluginTaskRequest: tasks, requestPluginTaskApproval: approval, pluginTargetSlot: f.slot,
    });
    expect(await send({ sender: { id: 1, isDestroyed: () => false } }, {
      ...f.request, type: 'targets-request', target: { kind: 'bot', id: 'chosen' }, delegation: { task: 'Do work' },
    })).toEqual({ ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } });
    expect(tasks).not.toHaveBeenCalled(); expect(approval).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled(); expect(receipts.size).toBe(0);
  });
  it('asks the main window for tasks then targets on first target use and keeps a declined capability quiet', async () => {
    const f = fixture();
    const ghost = { enabled: true, dir: '/fixture/plugin', approval: { state: 'approved', revision: 'r1' },
      manifest: { schemaVersion: 3, id: 'plugin', name: 'Plugin', version: '1.0.0', kind: 'chip', entry: 'main.js',
        agent: { tasks: true, targets: true, observe: true } } } as InstalledGhost;
    const prompts: string[][] = [];
    const answers = [true, true, false];
    const flags: Record<string, keyof InstalledGhost> = {
      tasks: 'taskCapabilityApproved', targets: 'targetCapabilityApproved', observe: 'observeCapabilityApproved',
    };
    const approveTaskCapability = vi.fn(async (_id: string, _revision: string, _current: () => boolean, capability: string) => {
      Object.assign(ghost, { [flags[capability]!]: true });
      return true;
    });
    const { send } = loadConsentPipe({
      ghostIdForLogicWebContents: () => 'plugin', requireGhostAvailableForActiveSession: () => {},
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      findGhostForInstanceId: () => ghost, isCurrentPluginInteraction: () => true, getGhostManager: () => ({ approveTaskCapability }),
      PluginTaskApprovalGate, ensurePluginTaskApproval, pluginCapabilityApproval, handlePluginTaskRequest, pluginTaskHandler: null,
      getDeepLinkMainWindow: () => ({ webContents: {} }), isTrustedAppRendererWindow: () => true,
      createWindowGhostInstallConsentPrompt: () => async ({ facts }: { facts: { added: Array<{ key: string }> } }) => {
        prompts.push(facts.added.map(item => item.key));
        return answers.shift() ?? false;
      },
      pluginTargetAuthorizationRevision: () => 'approved-install', pluginTargetSlot: f.slot,
    });
    const sender = { id: 1, isDestroyed: () => false };
    const denied = { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
    expect(await send({ sender }, { type: 'targets-request', kind: 'list', targetKind: 'task' })).toMatchObject({ ok: true });
    expect(prompts).toEqual([['agent:tasks'], ['agent:targets']]);
    const observe = { type: 'observe-request', kind: 'project-tasks', project: 'consent-project' };
    expect(await send({ sender }, observe)).toEqual(denied);
    expect(await send({ sender }, observe)).toEqual(denied);
    expect(prompts).toEqual([['agent:tasks'], ['agent:targets'], ['agent:observe']]);
    expect(approveTaskCapability.mock.calls.map(call => call[3])).toEqual(['tasks', 'targets']);
  });
  it('records fixed stage and reason codes for rejected target requests without identifiers', async () => {
    const warnings: unknown[][] = [];
    const log = { warn: (...args: unknown[]) => { warnings.push(args); } };
    const sender = { sender: { id: 1, isDestroyed: () => false } };
    const deps = (ghost: unknown, slot: PluginTargetSlot) => ({
      ghostIdForLogicWebContents: () => 'plugin-secret-id',
      requireGhostAvailableForActiveSession: () => {},
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      findGhostForInstanceId: () => ghost,
      handlePluginTaskRequest: async () => ({ ok: true }),
      pluginTaskHandler: null,
      requestPluginTaskApproval: async () => true,
      pluginTargetAuthorizationRevision: () => 'approved-install',
      pluginTargetSlot: slot,
      log,
    });
    const manifest = { schemaVersion: 3, id: 'plugin-secret-id', name: 'Secret Plugin Name', version: '1.0.0',
      kind: 'chip', entry: 'main.js', agent: { targets: true } };
    const missingCapability = loadPipe(deps({ manifest: { ...manifest, agent: {} } }, fixture().slot));
    expect(await missingCapability.send(sender, {
      type: 'targets-request', kind: 'resolve', session: 'group-session-secret',
    })).toEqual({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } });
    const deniedApproval = loadPipe({ ...deps({ manifest }, fixture().slot), requestPluginTaskApproval: async () => false });
    expect(await deniedApproval.send(sender, {
      type: 'targets-request', kind: 'resolve', session: 'group-session-secret',
    })).toEqual({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } });
    const unavailable = fixture();
    unavailable.slot.adapter!.targetForSession = async () => {
      throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
    };
    const groupSession = loadPipe(deps({ manifest }, unavailable.slot));
    expect(await groupSession.send(sender, {
      type: 'targets-request', kind: 'resolve', session: 'group-session-secret',
    })).toEqual({ ok: false, error: { code: 'TARGET_UNAVAILABLE', message: 'TARGET_UNAVAILABLE', retryable: false } });
    const canonical = fixture();
    canonical.candidates.mockResolvedValue([{ id: 'bot-secret', label: 'Partner', detail: '' }]);
    canonical.slot.adapter!.targetForSession = async () => ({ kind: 'bot', id: 'bot-secret' });
    canonical.slot.adapter!.session = async () => 'canonical-session-secret';
    const resolved = loadPipe(deps({ manifest }, canonical.slot));
    expect(await resolved.send(sender, {
      type: 'targets-request', kind: 'resolve', session: 'canonical-session-secret',
    })).toEqual({ ok: true, data: { kind: 'bot', id: 'bot-secret', label: 'Partner', detail: '' } });
    expect(warnings).toEqual([
      ['plugin target request failed', { stage: 'capability', code: 'PERMISSION_DENIED' }],
      ['plugin target request failed', { stage: 'authorization', code: 'PERMISSION_DENIED' }],
      ['plugin target request failed', { stage: 'resolve', code: 'TARGET_UNAVAILABLE' }],
    ]);
    const logged = JSON.stringify(warnings);
    expect(logged).not.toContain('plugin-secret-id');
    expect(logged).not.toContain('Secret Plugin Name');
    expect(logged).not.toContain('group-session-secret');
    expect(logged).not.toContain('canonical-session-secret');
  });
  it('records accepted target input once and preserves the Host parent across receipt replay', async () => {
    const f = fixture();
    const accepted: string[] = [];
    f.slot.adapter!.prepareInvocation = (_pluginId, _id, parent) => parent ?? 'host-root';
    f.slot.adapter!.acceptInvocation = (_pluginId, id) => { accepted.push(id); };
    const request = { ...f.request, invocationId: 'tool-parent' };
    await f.call(request);
    await f.call(request);
    expect(accepted).toEqual(['tool-parent']);
    expect([...receipts.values()][0]?.invocationId).toBe('tool-parent');
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each(['project', 'task', 'bot'])('queries and resolves %s metadata without changing delivery state', async (kind) => {
    const f = fixture();
    const target = { kind, id: 'chosen' };
    const view = { ...target, label: 'Chosen target', detail: '/workspace/example' };
    expect(await f.call({ kind: 'list', targetKind: kind })).toEqual({ targets: [view] });
    expect(await f.call({ kind: 'resolve', target })).toEqual(view);
    expect(receipts.size).toBe(0);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects a missing fixed target instead of selecting a substitute', async () => {
    const f = fixture();
    f.candidates.mockResolvedValue([{ id: 'other', label: 'Other target', detail: '' }]);
    await expect(f.call({ kind: 'resolve', target: f.request.target }))
      .rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('resolves a session without delivery and rechecks target availability and authorization', async () => {
    const f = fixture();
    expect(await f.call({ kind: 'resolve', session: 'session' })).toEqual({
      kind: 'task', id: 'chosen', label: 'Chosen target', detail: '/workspace/example',
    });
    expect(receipts.size).toBe(0);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    f.candidates.mockResolvedValue([]);
    await expect(f.call({ kind: 'resolve', session: 'session' })).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    f.slot.adapter!.targetForSession = async () => {
      f.guard.mockImplementation(() => { throw Object.assign(new Error('revoked'), { code: 'PERMISSION_DENIED' }); });
      return { kind: 'task', id: 'chosen' };
    };
    await expect(f.call({ kind: 'resolve', session: 'session' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
  it.each([{}, { session: '' }, { session: null }, { session: 1 }, { session: 'a\0b' },
    { session: 'a'.repeat(201) }, { session: 'session', target: { kind: 'task', id: 'chosen' } }])(
    'rejects invalid or ambiguous resolve selectors: %j', async selector => {
      await expect(fixture().call({ kind: 'resolve', ...selector })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    },
  );
  it('rejects a companion whose canonical session changed during resolution', async () => {
    const f = fixture();
    f.slot.adapter!.targetForSession = async () => ({ kind: 'bot', id: 'chosen' });
    await expect(f.call({ kind: 'resolve', session: 'chosen' })).resolves.toMatchObject({ kind: 'bot', id: 'chosen' });
    f.slot.adapter!.session = async () => 'replacement';
    await expect(f.call({ kind: 'resolve', session: 'chosen' })).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
  });
  it.each([false, true, 'ultrafast'] as const)('creates in the specified project with fastMode %s', async (fastMode) => {
    const f = fixture();
    const route = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: '', fastMode };
    const result = await f.call({ ...f.request, target: { kind: 'project', id: 'chosen' }, route, title: 'New task' });
    expect(result).toMatchObject({ accepted: true, delivery: 'queue' });
    expect(f.create).toHaveBeenCalledWith('plugin', 'chosen', expect.any(String), 'New task', route, expect.any(Function));
    expect(f.send.mock.calls[0]?.[1]).toBe(f.create.mock.calls[0]?.[2]);
  });
  it('advertises remote routes for project task creation independently of delegation', async () => {
    const f = fixture();
    expect(await f.call({ kind: 'capabilities' })).toMatchObject({ remoteRoutes: true,
      delegation: { execution: false } });
  });
  it.each(['accepted', 'pending', 'cancelled'] as const)('replays a pre-remote-route SQLite receipt after upgrade with status %s', async status => {
    const db = openReceiptDatabase();
    try {
      const receipt = {
        id: 'plugin-target:df6c18b9-9a5f-4cb4-9b59-6dece6e14533', pluginId: 'plugin', requestKey: 'send',
        hash: '46de348137c068bf1671058fe99e0a3d4c992f90f44620508ddfe4a2868467b0',
        target: { kind: 'project', id: 'chosen' }, approvalRevision: 'approved-install', status,
        taskId: '704a37cf-d138-479b-a513-0d2028d3426c', ...(status === 'accepted' ? { delivery: 'queue' } : {}),
      };
      const payload = JSON.stringify(receipt);
      const dbClient = { drizzle: drizzle(db) } as unknown as DbClient;
      await dbClient.drizzle.insert(pluginTaskRequests).values({
        id: receipt.id, pluginId: receipt.pluginId, operation: 'target', targetId: '',
        requestKey: receipt.requestKey, fingerprint: receipt.hash, payload, revision: 0, createdAt: 1,
      });
      const f = fixture();
      f.slot.adapter!.store = () => createPluginTargetStore(dbClient, () => {});
      const route = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: 'high', fastMode: false,
        agentDeviceId: 'share:provider', modelGroup: 'src:shared-model' };
      const request = { ...f.request, target: receipt.target, route };
      if (status === 'accepted') {
        await expect(f.call(request)).resolves.toEqual({ taskId: receipt.taskId, accepted: true, delivery: 'queue' });
        await expect(f.call({ ...request, route: { ...route, agentDeviceId: undefined, modelGroup: undefined } }))
          .resolves.toEqual({ taskId: receipt.taskId, accepted: true, delivery: 'queue' });
      } else {
        await expect(f.call(request)).rejects.toMatchObject({ code: status === 'pending' ? 'DELIVERY_UNCERTAIN' : 'SUPERSEDED' });
      }
      await expect(f.call({ ...request, text: 'changed' }))
        .rejects.toMatchObject({ code: status === 'cancelled' ? 'SUPERSEDED' : 'REQUEST_KEY_CONFLICT' });
      await expect(f.call({ ...request, route: { ...route, model: 'changed' } }))
        .rejects.toMatchObject({ code: status === 'cancelled' ? 'SUPERSEDED' : 'REQUEST_KEY_CONFLICT' });
      expect(f.create).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(await dbClient.drizzle.select({ fingerprint: pluginTaskRequests.fingerprint,
        payload: pluginTaskRequests.payload, revision: pluginTaskRequests.revision }).from(pluginTaskRequests))
        .toEqual([{ fingerprint: receipt.hash, payload, revision: 0 }]);
    } finally { db.close(); }
  });
  it.each([
    { agentDeviceId: 'other-computer' },
    { agentDeviceId: 'share:provider' },
    { modelGroup: 'src:shared-model' },
    { agentDeviceId: 'share:provider', modelGroup: 'src:shared-model' },
  ])('preserves the complete project model selection %j across creation and replay', async selection => {
    const f = fixture();
    const route = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: 'high', fastMode: false, ...selection };
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, route };
    const result = await f.call(request);
    expect([...receipts.values()][0]?.hash).toMatch(/^v2:[0-9a-f]{64}$/);
    expect(f.create.mock.calls[0]?.[4]).toEqual(route);
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    expect(await restarted.handle('plugin', structuredClone(request), f.guard)).toEqual(result);
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each([
    { agentDeviceId: 'share:provider' },
    { modelGroup: 'src:shared-model' },
  ])('rejects changing model source or group %j on an existing request', async selection => {
    const f = fixture();
    const route = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: '', fastMode: false };
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' }, route };
    await f.call(request);
    expect([...receipts.values()][0]?.hash).toMatch(/^v2:[0-9a-f]{64}$/);
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    await expect(restarted.handle('plugin', { ...request, route: { ...route, ...selection } }, f.guard))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each([
    { agentDeviceId: null }, { agentDeviceId: '' }, { agentDeviceId: 'local' },
    { agentDeviceId: 'other computer' }, { agentDeviceId: 'x'.repeat(129) },
    { modelGroup: null }, { modelGroup: '' }, { modelGroup: ' ' },
    { modelGroup: 'x'.repeat(129) }, { modelGroup: 'group\0id' },
  ])('rejects invalid project model source or group %j before reserving a request', async selection => {
    const f = fixture();
    const route = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: '', fastMode: false, ...selection };
    await expect(f.call({ ...f.request, target: { kind: 'project', id: 'chosen' }, route }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(receipts.size).toBe(0);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('carries screenshot bytes once and rejects a changed attachment on the same receipt', async () => {
    const f = fixture();
    const base64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
    const request = { ...f.request, attachments: [{ base64, name: 'window.png' }] };
    await Promise.all([f.call(request), f.call(structuredClone(request))]);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]?.[7]?.[0]).toMatchObject({ mimeType: 'image/png', name: 'window.png' });
    await expect(f.call({ ...request, attachments: [{ base64, name: 'other.png' }] }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(JSON.stringify([...receipts.values()])).not.toContain(base64);
    expect(JSON.stringify([...receipts.values()])).not.toContain('window.png');
  });
  it('rejects a forged media URL before creating or sending a target task', async () => {
    const f = fixture();
    await expect(f.call({ ...f.request, target: { kind: 'project', id: 'chosen' },
      attachments: [{ url: 'cindy-media://blobs/foreign.png' }] }))
      .rejects.toMatchObject({ code: 'INVALID_ATTACHMENTS' });
    expect(f.create).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it.each([undefined, 'queue', 'steer'] as const)('preserves requested delivery %s and reports actual delivery', async (delivery) => {
    const f = fixture();
    const request = { ...f.request, delivery };
    expect(await f.call(request)).toMatchObject({ accepted: true, delivery: 'queue' });
    const effective = delivery ?? 'steer';
    expect(f.send.mock.calls[0]?.[6]).toBe(effective);
    expect(await f.call({ ...request, delivery: effective })).toMatchObject({ accepted: true, delivery: 'queue' });
    await expect(f.call({ ...request, delivery: effective === 'steer' ? 'queue' : 'steer' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each(['task', 'bot'])('replays default %s steering after restart only for the same effective delivery', async kind => {
    const f = fixture();
    const request = { ...f.request, target: { kind, id: 'chosen' } };
    f.send.mockResolvedValueOnce('steer');
    const result = await f.call(request);
    expect(result).toMatchObject({ accepted: true, delivery: 'steer' });
    expect(f.send.mock.calls[0]?.[6]).toBe('steer');
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    const retry = (delivery: string) => restarted.handle('plugin', { ...request, delivery }, f.guard);
    await expect(retry('steer')).resolves.toEqual(result);
    await expect(retry('queue')).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each(['v2:', ''])('replays omitted delivery against the previous queue default for prefix "%s"', async prefix => {
    const f = fixture();
    const queued = { ...f.request, delivery: 'queue' };
    const result = await f.call(queued);
    const receipt = receipts.get(key('plugin', f.request.requestKey))!;
    receipt.hash = receipt.hash!.replace(/^v3:/, prefix);
    await expect(f.call(f.request)).resolves.toEqual(result);
    await expect(f.call(queued)).resolves.toEqual(result);
    await expect(f.call({ ...f.request, delivery: 'steer' })).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(f.call({ ...f.request, text: 'different' })).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it.each(['v2:', ''])('uses the stored delivery rules for concurrent retries with prefix "%s"', async prefix => {
    const f = fixture();
    const queue = { ...f.request, delivery: 'queue' };
    const steer = { ...f.request, delivery: 'steer' };
    const result = await f.call(queue);
    const receipt = receipts.get(key('plugin', f.request.requestKey))!;
    receipt.hash = receipt.hash!.replace(/^v3:/, prefix);
    const accepted = { status: 'fulfilled', value: result };
    const conflict = { status: 'rejected', reason: expect.objectContaining({ code: 'REQUEST_KEY_CONFLICT' }) };
    expect(await Promise.allSettled([f.call(f.request), f.call(queue), f.call(steer)]))
      .toEqual([accepted, accepted, conflict]);
    expect(await Promise.allSettled([f.call(steer), f.call(f.request), f.call(queue)]))
      .toEqual([conflict, accepted, accepted]);
    expect(f.send).toHaveBeenCalledOnce();
  });
  it('shares a new reservation only with equivalent steering requests', async () => {
    const f = fixture();
    const [first, steer, queue] = await Promise.allSettled([
      f.call(f.request), f.call({ ...f.request, delivery: 'steer' }), f.call({ ...f.request, delivery: 'queue' }),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(steer).toEqual(first);
    expect(queue).toMatchObject({ status: 'rejected', reason: { code: 'REQUEST_KEY_CONFLICT' } });
    expect(f.send).toHaveBeenCalledOnce();
  });
  it('reports steering and deduplicates an explicit queue retry', async () => {
    const f = fixture();
    f.send.mockResolvedValueOnce('steer');
    expect(await f.call({ ...f.request, requestKey: 'steer', delivery: 'steer' }))
      .toMatchObject({ accepted: true, delivery: 'steer' });
    const queued = { ...f.request, delivery: 'queue' };
    await f.call(queued);
    expect(await f.call(queued)).toMatchObject({ delivery: 'queue' });
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(f.send).toHaveBeenCalledTimes(2);
  });
  it.each([
    { delivery: 'interrupt' },
    { target: { kind: 'project', id: 'chosen' }, delivery: 'steer' },
    { target: { kind: 'task', id: 'chosen' }, route: {} },
    { target: { kind: 'remote', id: 'chosen' } },
  ])('rejects invalid delivery parameters %j before mutation', async (invalid) => {
    const f = fixture();
    await expect(f.call({ ...f.request, ...invalid })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });
  it('replays a completed receipt after Host restart without redelivery and isolates plugin keys', async () => {
    const f = fixture();
    const result = await f.call(f.request);
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    expect(await restarted.handle('plugin', f.request, f.guard)).toEqual(result);
    expect(f.send).toHaveBeenCalledOnce();
    await f.call(f.request, 'another-plugin');
    expect(f.send).toHaveBeenCalledTimes(2);
    await expect(f.call({ ...f.request, text: 'different' })).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  });
  it('does not retry an interrupted project creation after Host restart', async () => {
    const f = fixture();
    f.create.mockRejectedValueOnce(new Error('interrupted'));
    const request = { ...f.request, target: { kind: 'project', id: 'chosen' } };
    await expect(f.call(request)).rejects.toThrow('interrupted');
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    await expect(restarted.handle('plugin', request, f.guard)).rejects.toMatchObject({ code: 'DELIVERY_UNCERTAIN' });
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects late sends even when cancelled before send or Host restart', async () => {
    const f = fixture();
    await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    await expect(restarted.handle('plugin', f.request, f.guard)).rejects.toMatchObject({ code: 'SUPERSEDED' });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('cancels a send waiting for target discovery without creating or delivering', async () => {
    const f = fixture();
    const waiting = deferred<Array<{ id: string; label: string; detail: string }>>();
    f.candidates.mockReturnValueOnce(waiting.promise);
    const send = f.call(f.request);
    const rejected = expect(send).rejects.toMatchObject({ code: 'SUPERSEDED' });
    await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
    waiting.resolve([{ id: 'chosen', label: 'Chosen target', detail: '' }]);
    await rejected;
    expect(f.send).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });
  it('withdraws only the input clientId reserved by this plugin request', async () => {
    const f = fixture();
    await f.call(f.request);
    const input = f.send.mock.calls[0]!;
    await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
    expect(f.withdraw).toHaveBeenCalledWith(input[1], input[2], f.guard);
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'SUPERSEDED' });
  });
  it('keeps cancellation effective when the provider acknowledges after cancellation', async () => {
    const f = fixture();
    const entered = deferred<void>();
    const release = deferred<void>();
    f.send.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return 'queue';
    });
    const send = f.call(f.request);
    const rejected = expect(send).rejects.toMatchObject({ code: 'SUPERSEDED' });
    await entered.promise;
    await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
    release.resolve();
    await rejected;
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    await expect(restarted.handle('plugin', f.request, f.guard)).rejects.toMatchObject({ code: 'SUPERSEDED' });
    expect(f.send).toHaveBeenCalledOnce();
    const input = f.send.mock.calls[0]!;
    expect(f.withdraw.mock.calls.every(([taskId, clientId]) => taskId === input[1] && clientId === input[2])).toBe(true);
  });
  it('rechecks authorization after asynchronous discovery', async () => {
    const f = fixture();
    f.candidates.mockImplementationOnce(async () => {
      f.guard.mockImplementation(() => { throw Object.assign(new Error('revoked'), { code: 'PERMISSION_DENIED' }); });
      return [{ id: 'chosen', label: 'Chosen target', detail: '' }];
    });
    await expect(f.call(f.request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(receipts.size).toBe(0);
  });
  it('rechecks the canonical companion session immediately before delivery', async () => {
    const f = fixture();
    f.slot.adapter!.session = vi.fn().mockResolvedValueOnce('old-session').mockResolvedValue('new-session');
    await expect(f.call({ ...f.request, target: { kind: 'bot', id: 'chosen' } }))
      .rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    expect(f.send).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'new approval', 'cancelled', 'missing target', 'canonical changed'] as const)(
    'rejects restored queued delivery when %s', async change => {
      const f = fixture();
      await f.call(f.request);
      const [, taskId, clientId] = f.send.mock.calls[0]!;
      if (change === 'disabled') f.approvalRevision.mockReturnValue(null);
      if (change === 'new approval') f.approvalRevision.mockReturnValue('replacement-install');
      if (change === 'cancelled') await f.call({ kind: 'cancel', requestKey: f.request.requestKey });
      if (change === 'missing target') f.candidates.mockResolvedValue([]);
      if (change === 'canonical changed') f.slot.adapter!.session = async () => 'new-session';
      const restarted = new PluginTargetSlot();
      restarted.adapter = f.slot.adapter;
      await expect(restarted.assertQueuedDelivery(taskId, clientId)).rejects.toMatchObject({
        code: change === 'missing target' || change === 'canonical changed' ? 'TARGET_UNAVAILABLE' : 'PERMISSION_DENIED',
      });
    },
  );
  it('accepts an authorized restored receipt without needing its original logic page', async () => {
    const f = fixture();
    await f.call(f.request);
    const [, taskId, clientId] = f.send.mock.calls[0]!;
    const restarted = new PluginTargetSlot();
    restarted.adapter = f.slot.adapter;
    await expect(restarted.assertQueuedDelivery(taskId, clientId)).resolves.toBeUndefined();
    expect(f.send).toHaveBeenCalledOnce();
  });

});
