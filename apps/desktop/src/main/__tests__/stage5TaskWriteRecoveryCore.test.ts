import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { Session } from '../../../../../packages/maker-core/src/session.js';
import { createTaskWriteRecovery, type TaskRecoveryPorts } from '../stage5TaskWriteRecoveryCore.js';
import { PluginWriteAccessGate } from '../maker-ipc/pluginWriteAccessGate.js';
import { tx as runWorkerTransaction } from '../localDb/worker/opHandlers/tx.js';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(afterGrant?: (step: 'dispatch' | 'persist') => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'task-recovery-'));
  const storage = new Database(path.join(root, 'profile.sqlite'));
  cleanups.push(async () => { storage.close(); await rm(root, { recursive: true, force: true }); });
  storage.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, permission_mode TEXT, updated_at INTEGER);
    CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('task','ask',0)`);
  const dispatched: string[] = [];
  const logger = { child() { return logger; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const active = { authorized: true, identity: 'approved-release-2', revision: 1, plan: false,
    hold: false, fail: false, confirm: false };
  const entered = deferred(), resume = deferred(), cli = deferred(), unhold = deferred();
  const session = new Session({ id: 'task', agentKind: 'codex', workDir: root, permissionMode: 'ask',
    handle: { setInteractionResolver() {}, setPermissionMode: async (mode: string) => {
      if (mode === 'ask' && active.hold) { cli.release(); await unhold.promise; }
      dispatched.push(mode);
      if (mode === 'acceptEdits') await afterGrant?.('dispatch');
    } } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
    capabilities: { permissionModes: [{ id: 'ask' }, { id: 'acceptEdits' }], setPermissionModeMidSession: { supported: true } } as never,
    logger: logger as never });
  const db: NonNullable<ReturnType<TaskRecoveryPorts['database']>> = {
    async tx(name, args, _opts, preSend) {
      preSend?.();
      const result = runWorkerTransaction(storage, { name, args }) as { updated: boolean };
      if (args.mode === 'acceptEdits') await afterGrant?.('persist');
      return result;
    },
  };
  const gate = new PluginWriteAccessGate();
  const key = JSON.stringify(['plugin', 'task']);
  await gate.request(key, active.identity, 'acceptEdits', false, async () => ({ granted: false }));
  const configuration = vi.fn(() => { if (active.fail) throw new Error('config failure'); });
  const publish = vi.fn();
  const ports: TaskRecoveryPorts = {
    observation: task => ({
      document: active, bindings: [db, session], revision: task.revision, generation: [],
      receipt: { id: 'task', pluginId: 'plugin', operation: 'create', requestKey: 'key', fingerprint: 'fp',
        targetId: 'task', createdAt: 1, revision: 1, payload: '{}' },
    }),
    gate, database: () => db, receipt: async () => ({ operation: 'create', pluginId: 'plugin' }),
    installation: () => active.identity, live: () => session, configuration: () => ({ mode: 'ask', revision: 'r1' }),
    permissionAllowed: (m, ceiling) => m === ceiling,
    task: async () => ({ status: 'active', permissionMode: 'ask', revision: active.revision, planModeEnabled: active.plan }),
    assertIdle: async () => {}, confirm: async () => { entered.release(); if (active.confirm) await resume.promise; return true; },
    withTaskLocks: (_id, fn) => fn(), updateConfiguration: configuration, publish,
  };
  const check = () => { if (!active.authorized) throw new Error('revoked'); };
  const run = (retry: boolean) => createTaskWriteRecovery(ports)('task', retry, check);
  const saved = () => storage.prepare('SELECT permission_mode FROM sessions').pluck().get();
  expect(await run(false)).toMatchObject({ available: true });
  return { active, entered, resume, dispatched, cli, unhold, session, run, saved, configuration, publish, gate, key };
}

it.each(['revoke','upgrade','revision','plan','approved'])('confirmation rechecks the approved installation and revision: %s', async scenario => {
  const f = await fixture();
  f.active.confirm = true;
  expect(await f.run(false)).toMatchObject({ available: true });
  const result = f.run(true);
  await f.entered.promise;
  if (scenario === 'revoke') f.active.authorized = false;
  if (scenario === 'upgrade') f.active.identity = 'approved-release-3';
  if (scenario === 'revision') f.active.revision++;
  if (scenario === 'plan') f.active.plan = true;
  f.resume.release();
  const allowed = scenario === 'approved';
  if (allowed) await expect(result).resolves.toMatchObject({ granted: true });
  else await expect(result).rejects.toThrow();
  expect(f.dispatched).toEqual(allowed ? ['acceptEdits'] : []);
  expect(f.saved()).toBe(allowed ? 'acceptEdits' : 'ask');
  expect(f.configuration).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(f.publish).toHaveBeenCalledTimes(allowed ? 1 : 0);
  if (scenario === 'upgrade') {
    expect(await f.run(false)).toMatchObject({ available: false });
    await f.gate.request(f.key, f.active.identity, 'acceptEdits', false, async () => ({ granted: false }));
    await expect(f.run(true)).rejects.toThrow('Task permission request changed');
    expect(await f.run(false)).toMatchObject({ available: true });
    await expect(f.run(true)).resolves.toMatchObject({ granted: true });
    expect(f.dispatched).toEqual(['acceptEdits']);
    expect(f.saved()).toBe('acceptEdits');
    expect(f.publish).toHaveBeenCalledOnce();
  }
});

it.each(['revoked','replacement','authorized'])('checks the lease at actual Session dispatch after both queues: %s', async scenario => {
  const f = await fixture();
  f.active.hold = true;
  const busy = f.session.setPermissionMode('ask');
  await f.cli.promise;
  const calls = vi.spyOn(f.session, 'setPermissionMode');
  const queued = f.run(true);
  await vi.waitFor(() => expect(calls).toHaveBeenCalled(), { interval: 1 });
  if (scenario === 'revoked') f.active.authorized = false;
  if (scenario === 'replacement') f.active.identity = 'approved-release-3';
  f.unhold.release();
  await busy;
  if (scenario === 'authorized') await expect(queued).resolves.toMatchObject({ granted: true });
  else await expect(queued).rejects.toThrow();
  expect(f.dispatched.filter(mode => mode === 'acceptEdits')).toHaveLength(scenario === 'authorized' ? 1 : 0);
  expect(f.saved()).toBe(scenario === 'authorized' ? 'acceptEdits' : 'ask');
});

it('compensates the original live generation and SQLite transaction on configuration failure', async () => {
  const f = await fixture();
  f.active.fail = true;
  await expect(f.run(true)).rejects.toThrow('config failure');
  expect(f.dispatched).toEqual(['acceptEdits', 'ask']);
  expect(f.saved()).toBe('ask');
  expect(f.publish).not.toHaveBeenCalled();
});

it.each(['superseded', 'failed'])('does not revert SQLite when live permission compensation is %s', async scenario => {
  const persisted = deferred(), resume = deferred();
  const f = await fixture(async step => {
    if (step === 'persist') { persisted.release(); await resume.promise; }
  });
  f.active.fail = true;
  const compensation = vi.spyOn(f.session, 'setPermissionModeIfUnchanged');
  const result = f.run(true);
  await persisted.promise;
  if (scenario === 'superseded') await f.session.setPermissionMode('acceptEdits');
  else compensation.mockRejectedValueOnce(new Error('runtime unavailable'));
  resume.release();
  await expect(result).rejects.toThrow('config failure');
  expect(compensation).toHaveBeenCalledOnce();
  expect(f.session.permissionModeState.mode).toBe('acceptEdits');
  expect(f.saved()).toBe('acceptEdits');
  expect(f.publish).not.toHaveBeenCalled();
});

it('preserves the committed grant if publishing the notification fails', async () => {
  const f = await fixture();
  f.publish.mockImplementationOnce(() => { throw new Error('notification failure'); });
  await expect(f.run(true)).resolves.toMatchObject({ granted: true });
  expect(f.session.permissionModeState.mode).toBe('acceptEdits');
  expect(f.saved()).toBe('acceptEdits');
  expect(f.publish).toHaveBeenCalledOnce();
});

it.each([true, false])('conditional recovery rechecks the original lease inside the Session queue, revoked=%s', async revoked => {
  const f = await fixture();
  f.active.hold = true;
  const busy = f.session.setPermissionModeTracked('ask');
  await f.cli.promise;
  const expected = { mode: 'ask' as const, generation: f.session.permissionModeState.generation + 1 };
  const queued = f.session.setPermissionModeIfUnchanged(expected, 'acceptEdits', () => {
    if (!f.active.authorized) throw new Error('revoked');
  });
  f.active.authorized = !revoked;
  f.unhold.release();
  await busy;
  if (revoked) await expect(queued).rejects.toThrow('revoked');
  else await expect(queued).resolves.toBe(true);
  expect(f.dispatched).toEqual(revoked ? ['ask'] : ['ask', 'acceptEdits']);
});

it.each([
  ['dispatch', 'plugin'], ['persist', 'plugin'], ['dispatch', 'document'],
] as const)('compensates after %s when the original %s changes', async (boundary, change) => {
  const reached = deferred(), resume = deferred();
  const f = await fixture(async step => {
    if (step === boundary) { reached.release(); await resume.promise; }
  });
  const result = f.run(true);
  await reached.promise;
  expect(f.dispatched).toEqual(['acceptEdits']);
  expect(f.saved()).toBe(boundary === 'persist' ? 'acceptEdits' : 'ask');
  if (change === 'plugin') f.active.identity = 'approved-release-3';
  else f.active.authorized = false;
  resume.release();
  await expect(result).rejects.toThrow(change === 'plugin' ? /permission could not be confirmed/i : /revoked/);
  expect(f.session.permissionModeState.mode).toBe('ask');
  expect(f.dispatched).toEqual(['acceptEdits', 'ask']);
  expect(f.saved()).toBe('ask');
  expect(f.publish).not.toHaveBeenCalled();
});

it('never promotes a declined mode or reuses a retry queued before another confirmation', async () => {
  const f = await fixture();
  const attempt = vi.fn(async () => ({ granted: true }));
  await expect(f.gate.request(f.key, f.active.identity, 'bypassPermissions', true, attempt))
    .rejects.toThrow('Task permission request changed');
  const scope = {
    document: f.active, bindings: [f.active, f.session] as const, revision: 1, generation: [],
    receipt: { id: 'task', pluginId: 'plugin', operation: 'create' as const, requestKey: 'key',
      fingerprint: 'fp', targetId: 'task', createdAt: 1, revision: 1, payload: '{}' },
  };
  f.gate.windowRecovery(f.key, f.active.identity, scope, false);
  const queued = f.gate.windowRecovery(f.key, f.active.identity, scope, true)!;
  const wait = deferred();
  const pending = f.gate.request(f.key, f.active.identity, 'acceptEdits', true, async () => {
    await wait.promise;
    return { granted: false };
  });
  expect(f.gate.windowRecovery(f.key, f.active.identity, scope, true)).toBeNull();
  await expect(f.gate.request(f.key, f.active.identity, 'acceptEdits', true, attempt)).resolves.toEqual({ granted: false });
  wait.release();
  await pending;
  expect(queued.beforeRequest).toThrow('Task permission request changed');
  expect(attempt).not.toHaveBeenCalled();
});
