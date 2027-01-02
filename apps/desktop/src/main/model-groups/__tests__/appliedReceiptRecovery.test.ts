import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema';
import { applyAgentSwitchToSessionRowWithPorts, persistProviderGroupRouteRow } from '../../localDb/agentSwitchRows';
import {
  createSessionModelChoiceStore,
  finalizeAppliedSessionModelChoice,
} from '../../localDb/sessionModelChoice';
import { createModelGroupHandlers } from '../handlersCore';
import { createPendingAgentSwitchRegistry } from '../../maker-ipc/sessionAgentSwitchHandler';
import { acceptSessionRuntimeMutation, clearSessionRuntimeControlState } from '../../maker-ipc/sessionRuntimeControl';
import { runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts } from '../applyTurnRouting';
import { evaluateModelGroupBeforeSend } from '../turnRouting';
import {
  persistAppliedModelGroupBinding,
  bindModelGroupSession,
  readModelGroupBindingForDispatch,
  readModelGroupRoutedAccount,
  unbindModelGroupSession,
} from '../sessionBindings';
import { modelGroupCandidateKey } from '../../../shared/modelGroups';
import * as atomic from '../../utils/atomicWriteFile';

const fx = vi.hoisted(() => ({ file: '', db: () => ({}) }));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => 'fixture',
  ownerScopedPath: () => fx.file,
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => fx.db() }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

let dir: string, db: Database.Database;
const sid = 'task',
  selection = { type: 'route', id: 'r' } as const;
const target = { agentKind: 'pi', model: 'B', providerId: 'b' } as const;
const alt = { ...target, model: 'C', providerId: 'c' };
const key = modelGroupCandidateKey(target);
const rowPorts = {
  captureOwnerScope: () => null,
  isOwnerScopeCurrent: () => true,
  broadcastSessionPatched: vi.fn(),
};
const readDisk = () => JSON.parse(fs.readFileSync(fx.file, 'utf8'));
function open() {
  db = new Database(path.join(dir, 'fixture.db'));
  const client = { drizzle: drizzle(db, { schema }) };
  fx.db = () => client;
  const store = createSessionModelChoiceStore(() => client);
  const ports: RunModelGroupBeforeSendPorts = {
    hasPendingCredentialSwitch: () => false,
    commitRoutePick: () => {},
    readSession: async () =>
      db
        .prepare(
          "SELECT 'desktop' source, agent_kind agentKind, model, provider_id providerId, effort, scheduled_model_baseline scheduledModelBaseline, permission_mode permissionMode FROM sessions WHERE id=?",
        )
        .get(sid) as typeof target & { source: string; scheduledModelBaseline: string | null; permissionMode: string },
    readDeferredChoice: store.read,
    clearDeferredChoice: store.clear,
    commitUnchangedDeferredChoice: store.commit,
    settleAppliedChoice: (id) =>
      finalizeAppliedSessionModelChoice(store, id, (binding) => persistAppliedModelGroupBinding(id, binding)),
    resolveDeferredSelection: async () => ({
      outcome: 'routed',
      groupName: 'Route',
      route: { ...target, effort: 'high' },
      modelName: 'B',
      sourceName: 'b',
      why: 'only',
      trace: [],
      quota: null,
    }),
    applySameEngineRoute: async (args) => {
      await applyAgentSwitchToSessionRowWithPorts(
        sid,
        { agentKind: 'pi', model: args.model, providerId: args.providerId, effort: args.effort ?? undefined },
        rowPorts,
        args.modelChoiceCommit,
      );
      return {};
    },
    performCrossSwitch: vi.fn(),
    evaluateTurnRouting: async () => ({ action: 'keep', reason: 'unbound' }),
  };
  return { store, ports };
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'applied-receipt-recovery-'));
  fx.file = path.join(dir, 'bindings.json');
  open();
  db.exec(
    "CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT,pending_model_choice TEXT,model TEXT,provider_id TEXT,agent_kind TEXT,agent_device_id TEXT,orca_remote_lead TEXT,sdk_session_id TEXT,context_tokens INTEGER NOT NULL DEFAULT 0,effort TEXT,fast_mode INTEGER,scheduled_model_baseline TEXT,permission_mode TEXT DEFAULT 'ask',updated_at INTEGER); INSERT INTO sessions(id,status,agent_kind,provider_id,model) VALUES('task','active','pi','a','A')",
  );
  db.close();
});
afterEach(() => {
  vi.restoreAllMocks();
  if (db.open) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
it('keeps the confirmed pick when only the blocked input changes and drops it on a fresh choice', async () => {
  const { store } = open();
  const intent = { targetAgentKind: target.agentKind, targetAgentDeviceId: null, providerId: target.providerId, model: target.model };
  const signature = { kind: 'manual' as const, intent };
  const raw = await store.write(sid, signature);
  const revision = (await store.read(sid))!.revision;
  persistAppliedModelGroupBinding(sid, { selection, pickedKey: key }, revision);
  const registry = createPendingAgentSwitchRegistry({ ...store, scopeKey: () => 'fixture' });
  await registry.restore!(sid);
  await registry.rememberBlockedLocalInput!(sid, registry.get(sid)!, 'blocked');
  expect(await store.clear(sid, raw)).toBe(false);
  db.close();
  const reopened = open().store;
  const restored = createPendingAgentSwitchRegistry({ ...reopened, scopeKey: () => 'fixture' });
  await restored.restore!(sid);
  expect(restored.get(sid)).toMatchObject({ modelGroupPickedKey: key, blockedLocalInputClientId: 'blocked' });
  await reopened.write(sid, signature);
  await restored.restore!(sid);
  expect(restored.get(sid)?.modelGroupPickedKey).toBeUndefined();
});
it.each(['clear-error', 'clear-refused', 'no-account', 'account-mismatch', 'route-error', 'saved', 'archived'])(
  'replaces a deferred ACP choice together with the task account and dispatch route (%s)', async mode => {
    const { store } = open();
    const saves = mode === 'saved' || mode === 'archived';
    const acp = { agentKind: 'acp' as const, providerId: 'acp-plugin:test:engine', model: 'same' };
    const route = mode === 'no-account' ? acp : { ...acp, accountId: 'next' };
    const raw = await store.write(sid, { kind: 'route', selection, options: { fastMode: true } });
    let account = 'previous';
    let pending = modelGroupCandidateKey({ ...acp, accountId: account });
    expect(bindModelGroupSession(sid, selection, pending)).toBe(true);
    const prior = readDisk();
    if (mode === 'route-error') vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => { throw Error('disk'); });
    const handlers = createModelGroupHandlers({
      runtime: () => { throw Error('Unexpected runtime lookup'); },
      isDeviceLink: () => false, deviceLinkOrigin: () => undefined, routeNotePorts: {} as never,
      readSessionTarget: async () => ({ ...acp, status: mode === 'archived' ? 'archived' : 'active' }),
      readSessionModelChoice: store.read,
      readTaskAccount: () => account,
      hasLiveSession: () => false, rebuildForAccountChange: vi.fn(),
      pinLocalSource: (_id, request) => {
        const saved = account;
        if (mode !== 'account-mismatch') account = request.accountId!;
        request.onReplaced?.(async () => { account = saved; });
        return true;
      },
      readPendingSessionTarget: () => ({ ...acp, pickedKey: pending }),
      markPendingModelGroupPick: (_id, next) => { pending = next; },
      cancelDeferredRouteChoice: async (id, _guard, replacement) => {
        expect(replacement?.expected).toBe(raw);
        if (mode === 'clear-error') throw Error('clear failed');
        if (mode === 'no-account') return false;
        return store.clear(id, mode === 'clear-refused' ? 'stale' : raw, replacement?.publish);
      },
    });
    const result = handlers.bindSession({ sessionId: sid, selection, route, confirmBinding: true });
    if (mode === 'clear-error') await expect(result).rejects.toThrow('clear failed');
    else if (mode === 'route-error') await expect(result).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    else expect((await result)?.deferred === false).toBe(saves);
    const expected = saves ? 'next' : 'previous';
    expect(account).toBe(expected);
    expect(await readModelGroupRoutedAccount(sid, acp.providerId)).toBe(expected);
    expect(pending).toBe(modelGroupCandidateKey({ ...acp, accountId: expected }));
    if (!saves) expect(readDisk()).toEqual(prior);
    expect((await store.read(sid))?.raw).toBe(saves ? undefined : raw);
  },
);

it('does not restore an old choice over a newer one when publishing fails', async () => {
  const { store } = open();
  const raw = await store.write(sid, { kind: 'route', selection, options: {} });
  const next = await store.write(sid, { kind: 'route', selection, options: { effort: 'high' } });
  expect(await store.clear(sid, raw, () => { throw Error('stale choice'); })).toBe(false);
  expect(await store.clear(sid, next, () => {
    db.prepare('UPDATE sessions SET pending_model_choice = ? WHERE id = ?').run(raw, sid);
    return false;
  })).toBe(false);
  expect((await store.read(sid))?.raw).toBe(raw);
});

it('persists outstanding Worker providers with the route change', async () => {
  open();
  db.prepare("UPDATE sessions SET agent_device_id='A', orca_remote_lead=? WHERE id=?")
    .run(JSON.stringify({ leadDeviceId: 'lead', leadSessionId: 'task', workerLabel: 'worker' }), sid);
  await persistProviderGroupRouteRow(sid, { agentDeviceId: 'B', providerId: 'b' });
  await persistProviderGroupRouteRow(sid, { agentDeviceId: 'B', providerId: 'b2' });
  const readPrevious = () => JSON.parse(db.prepare('SELECT orca_remote_lead FROM sessions WHERE id=?').pluck().get(sid) as string);
  expect(readPrevious()).toMatchObject({ previousProviderDevices: ['A'] });
  for (const device of ['A', null]) {
    await applyAgentSwitchToSessionRowWithPorts(sid, { ...target, agentDeviceId: device }, rowPorts);
  }
  db.close();
  open();
  expect(readPrevious()).toMatchObject({ previousProviderDevices: ['A', 'B'] });
});

it.each([false, true])('preserves task effort after route commit, interruption=%s', async (interrupted) => {
  const { store, ports } = open();
  await store.write(sid, { kind: 'route', selection, options: { taskEffort: true, effort: 'high' } });
  if (interrupted) {
    await expect(
      runModelGroupBeforeSend(
        {
          ...ports,
          settleAppliedChoice: async () => {
            throw Error('cut before JSON');
          },
        },
        sid,
      ),
    ).rejects.toThrow('cut before JSON');
    expect((await store.read(sid))?.choice).toMatchObject({
      kind: 'applied',
      binding: { selection, pickedKey: key, options: { taskEffort: true, taskEffortLevel: 'high' } },
    });
    db.close();
    const recovered = open();
    await runModelGroupBeforeSend(recovered.ports, sid);
  } else await runModelGroupBeforeSend(ports, sid);
  expect(db.prepare('SELECT model,effort,pending_model_choice FROM sessions').get()).toEqual({
    model: 'B',
    effort: 'high',
    pending_model_choice: null,
  });
  const entry = readDisk().bindings[sid];
  expect(entry.pickedKey).toBe(key);
  expect(entry.taskEffort).toBe(true);
  expect(entry.taskEffortLevel).toBe('high');
});
it.each([false, true])('finishes manual unbinding after a transient write failure=%s', async (fail) => {
  const { store } = open();
  expect(bindModelGroupSession(sid, selection, key)).toBe(true);
  const expected = await store.write(sid, {
    kind: 'manual',
    intent: {
      targetAgentKind: 'pi',
      model: 'C',
      providerId: 'c',
      targetAgentDeviceId: 'computer-c',
      rememberRemoteSelection: true,
    },
  });
  await applyAgentSwitchToSessionRowWithPorts(sid, { ...alt, agentDeviceId: 'computer-c' }, rowPorts, {
    expected,
    binding: null,
  });
  db.close();
  const recovered = open();
  expect((await recovered.store.read(sid))?.choice).toEqual({ kind: 'applied', binding: null });
  const write = vi.spyOn(atomic, 'atomicWriteFileSync');
  if (fail)
    write.mockImplementationOnce(() => {
      throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    });
  if (fail) {
    await expect(runModelGroupBeforeSend(recovered.ports, sid)).rejects.toThrow();
    expect((await recovered.store.read(sid))?.choice.kind).toBe('applied');
    expect(readDisk().bindings[sid]).toBeDefined();
  }
  await runModelGroupBeforeSend(recovered.ports, sid);
  expect(write).toHaveBeenCalledTimes(fail ? 2 : 1);
  expect(await recovered.store.read(sid)).toBeNull();
  expect(readDisk().bindings[sid]).toBeUndefined();
  expect(readDisk().detached[sid]).toBeTypeOf('number');
});
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])('handles an ordinary automatic switch, with receipt=%s, switch succeeds=%s', async (receipt, success) => {
  const { store } = open();
  const expected = await store.write(sid, { kind: 'route', selection, options: {} });
  await applyAgentSwitchToSessionRowWithPorts(sid, target, rowPorts, {
    expected,
    binding: { selection, pickedKey: key },
  });
  if (!receipt) await openAfterClose().ports.settleAppliedChoice!(sid);
  const { ports, store: recovered } = openAfterClose();
  const note = vi.fn(async () => {});
  const apply = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async (args) =>
    success ? ports.applySameEngineRoute(args) : { deferred: true },
  );
  const turn = runModelGroupBeforeSend(
    {
      ...ports,
      applySameEngineRoute: apply,
      writeSwitchNote: note,
      evaluateTurnRouting: (id, current, turn) =>
        evaluateModelGroupBeforeSend(
          {
            readBinding: readModelGroupBindingForDispatch,
            config: () => ({
              routes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [target, alt] }],
            }),
            candidateFacts: async () =>
              [target, alt].map((c) => ({
                available: c === alt,
                modelName: c.model,
                sourceName: c.providerId,
                windows: null,
              })),
            now: () => Date.now(),
          },
          id,
          current,
          turn,
        ),
    },
    sid,
  );
  expect((await turn).switched).toBe(success);
  expect(apply.mock.calls[0][0].routeChangeAttribution).toEqual({
    by: 'model-group',
    reason: 'preflight-unavailable',
  });
  expect(db.prepare('SELECT model FROM sessions').pluck().get()).toBe(success ? 'C' : 'B');
  expect(await recovered.read(sid)).toBeNull();
  expect(note).toHaveBeenCalledTimes(success ? 1 : 0);
});
function openAfterClose() {
  db.close();
  return open();
}

it('an already detached task returns false without a write failure', () => {
  expect(unbindModelGroupSession(sid)).toBe(false);
  expect(readDisk().detached[sid]).toBeTypeOf('number');
  const write = vi.spyOn(atomic, 'atomicWriteFileSync');
  expect(unbindModelGroupSession(sid)).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it.each(['legacy', 'reset'] as const)('settles an unchanged route with a %s receipt', async (mode) => {
  const { store, ports } = open();
  expect(
    bindModelGroupSession(sid, selection, key, Date.now(), { taskEffort: true, taskEffortLevel: 'high' }),
  ).toBe(true);
  if (mode === 'legacy') {
    await store.write(sid, { kind: 'applied', binding: { selection, pickedKey: key } });
  } else {
    db.exec("UPDATE sessions SET model='B', provider_id='b', effort='high'");
    await store.write(sid, { kind: 'route', selection, options: {} });
    await expect(
      runModelGroupBeforeSend(
        {
          ...ports,
          commitUnchangedDeferredChoice: async (id, commit) => {
            await store.write(id, { kind: 'applied', binding: commit.binding }, commit.expected);
          },
          settleAppliedChoice: async () => {
            throw Error('interrupted');
          },
        },
        sid,
      ),
    ).rejects.toThrow('interrupted');
    expect((await store.read(sid))?.choice).toMatchObject({ binding: { options: { taskEffort: false } } });
  }
  const recovered = openAfterClose();
  await runModelGroupBeforeSend(recovered.ports, sid);
  expect(await recovered.store.read(sid)).toBeNull();
  expect(readDisk().bindings[sid].taskEffortLevel).toBe(mode === 'legacy' ? 'high' : undefined);
});

it.each(['switch', 'unchanged', 'scheduled-override'] as const)(
  'handles deferred route choice with scheduled_model_baseline (%s)',
  async (mode) => {
    const { store, ports } = open();
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: null,
      effort: 'high',
      fastMode: false,
      scopeId: 'scope-1',
    });
    if (mode === 'unchanged') {
      db.exec("UPDATE sessions SET model='B', provider_id='b', effort='high'");
    }
    db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(baseline, sid);
    await store.write(sid, { kind: 'route', selection, options: { effort: 'high', taskEffort: true } });

    const res = await runModelGroupBeforeSend(ports, sid, { scheduled: mode === 'scheduled-override' });

    const row = db
      .prepare('SELECT model, provider_id, pending_model_choice, scheduled_model_baseline FROM sessions WHERE id = ?')
      .get(sid) as {
      model: string;
      provider_id: string;
      pending_model_choice: string | null;
      scheduled_model_baseline: string | null;
    };
    if (mode === 'scheduled-override') {
      expect(res.switched).toBe(false);
      expect(row.model).toBe('A');
      expect(row.scheduled_model_baseline).toBe(baseline);
      expect((await store.read(sid))?.choice.kind).toBe('route');
      return;
    }
    expect(res.switched).toBe(mode === 'switch');
    expect(row).toEqual({
      model: 'B',
      provider_id: 'b',
      pending_model_choice: null,
      scheduled_model_baseline: null,
    });
    expect(readDisk().bindings[sid].pickedKey).toBe(key);
  },
);

it.each([true, false])('never sends on the temporary model after the deferred route is deleted (restored=%s)', async (restored) => {
  const { store, ports } = open();
  db.exec("UPDATE sessions SET scheduled_model_baseline = 'baseline'");
  await store.write(sid, { kind: 'route', selection, options: {} });
  const route = runModelGroupBeforeSend({
    ...ports,
    resolveDeferredSelection: async () => ({ outcome: 'missing', groupName: 'Removed', trace: [] }),
    restoreScheduledBaseline: async () => {
      expect(await store.read(sid)).toBeNull();
      if (restored) db.exec("UPDATE sessions SET model = 'saved', scheduled_model_baseline = NULL");
    },
  }, sid);
  if (restored) await expect(route).resolves.toEqual({ switched: false });
  else await expect(route).rejects.toThrow('scheduled model has not been restored');
  expect((await ports.readSession(sid))?.model).toBe(restored ? 'saved' : 'A');
});

it.each([
  { runtime: alt, effort: 'high', fastMode: false, reapply: true },
  { runtime: target, effort: 'low', fastMode: false, reapply: true },
  { runtime: target, effort: 'high', fastMode: true, reapply: true },
  { runtime: target, effort: 'high', fastMode: false, reapply: false },
] as const)('checks the runtime before skipping a saved route ($runtime.model, $effort, fast=$fastMode)', async ({
  runtime, effort, fastMode, reapply,
}) => {
  const { store, ports } = open();
  db.exec("UPDATE sessions SET model='B', provider_id='b', effort='high'");
  await store.write(sid, { kind: 'route', selection, options: {} });
  const applySameEngineRoute = vi.fn(ports.applySameEngineRoute);
  try {
    acceptSessionRuntimeMutation({
      sessionId: sid, source: 'fallback', profile: { ...runtime, effort, fastMode }, deferred: false,
    });
    await runModelGroupBeforeSend({ ...ports, applySameEngineRoute }, sid);
    if (reapply) {
      expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ model: 'B', providerId: 'b', effort: 'high', fastMode: false }));
    } else {
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    }
    expect(await store.read(sid)).toBeNull();
  } finally {
    clearSessionRuntimeControlState(sid);
  }
});

it('commits an unchanged route through runtime when the saved permission needs to be restored', async () => {
  const { store, ports } = open();
  const baseline = JSON.stringify({ ...target, scopeId: 'scope', effort: null, fastMode: false, permissionMode: 'bypassPermissions' });
  db.prepare("UPDATE sessions SET model='B', provider_id='b', effort='high', scheduled_model_baseline=?").run(baseline);
  await store.write(sid, { kind: 'route', selection, options: {} });
  await runModelGroupBeforeSend({
    ...ports,
    applySameEngineRoute: (args) => ports.applySameEngineRoute({
      ...args, modelChoiceCommit: { ...args.modelChoiceCommit!, permissionMode: 'bypassPermissions' },
    }),
  }, sid);
  expect(await ports.readSession(sid)).toMatchObject({ model: 'B', permissionMode: 'bypassPermissions', scheduledModelBaseline: null });
  expect(await store.read(sid)).toBeNull();
});

it('keeps a concurrently edited permission baseline and the pending route rather than committing the old permission', async () => {
  const { store, ports } = open();
  db.exec("UPDATE sessions SET scheduled_model_baseline = 'old'");
  await store.write(sid, { kind: 'route', selection, options: {} });
  await expect(runModelGroupBeforeSend({
    ...ports,
    applySameEngineRoute: (args) => {
      db.exec("UPDATE sessions SET scheduled_model_baseline = 'new'");
      return ports.applySameEngineRoute(args);
    },
  }, sid)).rejects.toThrow('Model selection changed');
  expect(await ports.readSession(sid)).toMatchObject({ model: 'A', scheduledModelBaseline: 'new', permissionMode: 'ask' });
  expect((await store.read(sid))?.choice.kind).toBe('route');
});
