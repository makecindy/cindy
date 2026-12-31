import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session, type AgentSessionHandle, type Maker } from '@cindy/maker-core';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import type { DbClient } from '../../localDb/client/DbClient';
import { tx } from '../../localDb/worker/opHandlers/tx';
import * as modelGroups from '../../model-groups/sessionBindings';
import { hasSendToSessionLock, withSendToSessionLock } from '../sendToSessionLock';
import { MAKER_INVOKE } from '../channels';
import { createPendingAgentSwitchRegistry, registerMakerSessionAgentSwitchHandler, type MakerSessionAgentSwitchHandlerDeps } from '../sessionAgentSwitchHandler';
import { IpcHarness } from './helpers/ipcHarness';
import { testModelChoiceStore } from './helpers/modelChoiceStore';
import { batchPermissionGuard, parseBatchPermissionRequest } from '../sessionBatchPermissionCore';
import { commitSessionPermissionModeWith } from '../sessionPermissionSettings';

const binding = { selection: { type: 'route', id: 'coding' }, pickedKey: 'demo', at: 1 } as const;
const expected = {
  dataOwnerId: 'owner', ownerGeneration: 1, agentKind: 'codex', model: 'demo', providerId: null,
  permissionMode: 'ask', effort: 'high', fastMode: false, activeTurnStartedAt: 10, runtimeGeneration: 0,
} as const;

describe('idle-only batch permission commit', () => {
  let db: Database.Database;
  let client: DbClient;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_kind TEXT, model TEXT, provider_id TEXT,
        permission_mode TEXT, effort TEXT, fast_mode INTEGER, status TEXT, active_turn_started_at INTEGER,
        last_turn_ended_at INTEGER, agent_device_id TEXT, remote_host_id TEXT, scheduled_model_baseline TEXT,
        orca_role TEXT, source TEXT, updated_at INTEGER, pending_model_choice TEXT);
      INSERT INTO sessions VALUES ('task','codex','demo',NULL,'ask','high',0,'active',10,11,NULL,NULL,NULL,NULL,'desktop',0,NULL);
      CREATE TABLE messages (session_id TEXT, client_id TEXT);
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    `);
    const limit = async () => db.prepare('SELECT agent_kind AS agentKind, permission_mode AS permissionMode FROM sessions').all();
    client = {
      query: async (sql: string, params: unknown[]) => db.prepare(sql).all(...params),
      queryOne: async (sql: string, params: unknown[]) => db.prepare(sql).get(...params),
      drizzle: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) },
      tx: async (name: string, args: unknown, _transfer: unknown, preSend: () => void) => {
        preSend();
        return tx(db, { name, args });
      },
    } as unknown as DbClient;
    setCurrentDbClient(client, 'owner');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearCurrentDbClient(client);
    db.close();
  });

  function savePausedQueue() {
    db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run('task', JSON.stringify([
      { clientId: 'queued', text: 'pending', persistedContent: 'pending', chatMessage: { role: 'user', content: 'pending' },
        createOpts: { agentKind: 'codex' } },
      { type: 'queue-user-paused', version: 1 },
    ]));
  }

  function fixture(session?: Session, reportUnsupportedPiPermissionMode = false) {
    const busy = vi.fn(() => session?.isTurnRunning() ?? false);
    const leased = vi.fn(async () => false);
    const snapshot = session?.agentKind === 'pi' ? { ...expected, agentKind: 'pi' as const } : expected;
    const guard = batchPermissionGuard('task', snapshot, {
      operation: 'permission', owner: () => expected, busy, leased, runtimeGeneration: () => 0,
    });
    const setPermissionMode = vi.fn(async (_mode: string, check?: () => void) => { check?.(); });
    const live = session ?? { permissionModeState: { mode: 'ask' }, setPermissionMode };
    const patched = vi.fn();
    const commit = () => commitSessionPermissionModeWith({
      maker: { getSession: () => live } as unknown as Pick<Maker, 'getSession'>,
      assertPermissionSettingsEditable: async () => {},
      broadcastSessionPatched: patched,
      syncBotLinkedLanePermissions: async () => {},
      onBotPermissionChanged: () => {},
      markRemoteSettingPersistedInsideHandler() {},
      log: { warn: vi.fn() } as never,
    }, 'task', 'bypassPermissions', false, undefined, reportUnsupportedPiPermissionMode, guard);
    const stored = () => db.prepare('SELECT permission_mode FROM sessions').pluck().get();
    return { commit, stored, setPermissionMode, patched, busy, leased, guard };
  }

  it('keeps the Pi capability check active inside a guarded permission commit', async () => {
    db.exec("UPDATE sessions SET agent_kind = 'pi'");
    const setPermissionMode = vi.fn();
    const session = {
      agentKind: 'pi', getStatus: () => 'active', hasStartedClosing: () => false, isTurnRunning: () => false,
      permissionModeState: { mode: 'ask' }, capabilities: { permissionModes: [{ id: 'ask' }] }, setPermissionMode,
    } as unknown as Session;
    const task = fixture(session, true);
    await expect(task.commit()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(task.stored()).toBe('ask');
    expect(task.patched).not.toHaveBeenCalled();
    expect(hasSendToSessionLock('task')).toBe(false);
  });

  it.each(['idle', 'turn started', 'another write'] as const)('checks a loaded session at the permission write boundary (%s)', async state => {
    let running = false;
    const write = vi.fn(async () => { expect(session.isTurnRunning()).toBe(true); });
    const session = new Session({
      id: 'task', workDir: process.cwd(), agentKind: 'codex', permissionMode: 'ask',
      capabilities: {
        permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }],
        setPermissionModeMidSession: { supported: true },
      } as never,
      handle: {
        agentKind: 'codex', isTurnRunning: () => running, setPermissionMode: write,
        setInteractionResolver() {}, async close() {}, async abort() {}, async *events() {},
      } as unknown as AgentSessionHandle,
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } },
      turnStallMs: 0,
    });
    const task = fixture(session);
    try {
      if (state !== 'idle') {
        let queued: Promise<void> | undefined;
        const setMode = session.setPermissionMode.bind(session);
        vi.spyOn(session, 'setPermissionMode').mockImplementationOnce((mode, check) => {
          const pending = setMode(mode, check);
          if (state === 'turn started') running = true;
          else queued = setMode('ask');
          return pending;
        });
        await expect(task.commit()).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
        await queued;
        expect(write).not.toHaveBeenCalledWith('bypassPermissions');
        expect(write).toHaveBeenCalledTimes(state === 'another write' ? 1 : 0);
        expect(task.stored()).toBe('ask');
        running = false;
      } else {
        await expect(task.commit()).resolves.toBe(true);
        expect(write).toHaveBeenCalledWith('bypassPermissions');
        expect(task.stored()).toBe('bypassPermissions');
      }
      expect(session.isTurnRunning()).toBe(false);
      expect(session.permissionModeState.mode).toBe(task.stored());
    } finally {
      await session.close();
    }
  });

  it('requires a complete snapshot and a supported mode in the local request', () => {
    expect(parseBatchPermissionRequest('task', { mode: 'auto', expected })).toEqual({ id: 'task', mode: 'auto', expected });
    expect(() => parseBatchPermissionRequest('task', { mode: 'auto' })).toThrow();
    expect(() => parseBatchPermissionRequest('task', { mode: 'unknown', expected })).toThrow();
    expect(() => parseBatchPermissionRequest('task', { mode: 'auto', expected: { ...expected, dataOwnerId: null } })).toThrow();
  });

  it('refuses a new owner epoch even when the task id still matches', async () => {
    const task = fixture();
    setCurrentDbClient(client, 'owner');
    await expect(task.commit()).rejects.toThrow();
    expect(task.setPermissionMode).not.toHaveBeenCalled();
    expect(task.stored()).toBe('ask');
  });

  it('allows permission-only edits without consulting or changing the model group', async () => {
    const readBinding = vi.spyOn(modelGroups, 'readModelGroupSessionBinding').mockReturnValue(binding);
    const task = fixture();
    await expect(task.commit()).resolves.toBe(true);
    expect(task.stored()).toBe('bypassPermissions');
    expect(readBinding).not.toHaveBeenCalled();
    expect(hasSendToSessionLock('task')).toBe(false);
  });

  it('rejects a paused queue before runtime mutation even when no queue is loaded', async () => {
    const task = fixture();
    savePausedQueue();
    await expect(task.commit()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(task.setPermissionMode).not.toHaveBeenCalled();
    expect(task.stored()).toBe('ask');
    expect(task.patched).not.toHaveBeenCalled();
  });

  it('rolls back the runtime permission when queued input arrives before persistence', async () => {
    const task = fixture();
    task.setPermissionMode.mockImplementationOnce(async (_mode, check) => {
      check?.();
      savePausedQueue();
    });
    await expect(task.commit()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(task.setPermissionMode).toHaveBeenLastCalledWith('ask');
    expect(task.stored()).toBe('ask');
    expect(task.patched).not.toHaveBeenCalled();
  });

  it.each(['invalid', '{}', '[{"clientId":"queued"}]', '[{"type":"orca-report-stop","version":1,"text":"queued"}]'])(
    'refuses a nonempty or unreadable stored queue %s', async payload => {
      const task = fixture();
      db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run('task', payload);
      await expect(task.commit()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(task.setPermissionMode).not.toHaveBeenCalled();
      expect(task.stored()).toBe('ask');
    },
  );

  it.each(['[]', '[{"type":"orca-report-stop","version":1}]'])('allows an empty queue snapshot %s', async payload => {
    const task = fixture();
    db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run('task', payload);
    db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run('other', '[{"clientId":"pending"}]');
    await expect(task.commit()).resolves.toBe(true);
    expect(task.stored()).toBe('bypassPermissions');
  });

  it('checks persisted turn leases again in the transaction', async () => {
    const task = fixture();
    task.setPermissionMode.mockImplementationOnce(async (_mode, check) => {
      check?.();
      db.exec("INSERT INTO messages VALUES ('task', 'session:turn-lease:v1:other')");
    });
    await expect(task.commit()).rejects.toThrow();
    expect(task.setPermissionMode).toHaveBeenLastCalledWith('ask');
    expect(task.stored()).toBe('ask');
    expect(task.patched).not.toHaveBeenCalled();
  });

  it('holds the send lock through runtime mutation and persistence', async () => {
    const task = fixture();
    const observed: unknown[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    task.setPermissionMode.mockImplementationOnce(async (_mode, check) => {
      check?.();
      entered.resolve();
      await release.promise;
    });
    const commit = task.commit();
    await entered.promise;
    const send = withSendToSessionLock('task', async () => { observed.push(task.stored()); });
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      expect(observed).toEqual([]);
    } finally {
      release.resolve();
    }
    await commit;
    await send;
    expect(observed).toEqual(['bypassPermissions']);
    expect(task.patched).toHaveBeenCalledOnce();
  });

  it('refuses a send already holding the lock', async () => {
    const task = fixture();
    await withSendToSessionLock('task', async () => {
      await expect(task.commit()).rejects.toThrow();
    });
    expect(task.setPermissionMode).not.toHaveBeenCalled();
    expect(task.stored()).toBe('ask');
  });

  it('refuses an active turn lease or a queued turn at the runtime boundary', async () => {
    const task = fixture();
    task.leased.mockResolvedValueOnce(true);
    await expect(task.commit()).rejects.toThrow();
    expect(task.setPermissionMode).not.toHaveBeenCalled();
    task.setPermissionMode.mockImplementationOnce(async (_mode, check) => {
      task.busy.mockReturnValue(true);
      check?.();
    });
    await expect(task.commit()).rejects.toThrow();
    expect(task.stored()).toBe('ask');
    expect(task.patched).not.toHaveBeenCalled();
  });

  it('does not write a deferred model switch after the task starts running', async () => {
    const task = fixture();
    const writePendingSwitch = vi.fn(async () => {});
    task.busy.mockReturnValueOnce(false).mockReturnValueOnce(true);

    await expect((async () => {
      await task.guard.assertCurrent();
      await writePendingSwitch();
    })()).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(writePendingSwitch).not.toHaveBeenCalled();
  });

  it.each(['running', 'changed', 'stale', 'paused', 'bound', 'bound during switch', 'runtime changed', 'idle'] as const)('guards desktop batch switches through IPC when the task is %s', async state => {
    let bound = state === 'bound';
    const readBinding = vi.spyOn(modelGroups, 'readModelGroupSessionBinding').mockImplementation(id => {
      expect(hasSendToSessionLock(id)).toBe(true);
      return bound ? binding : null;
    });
    const ipc = new IpcHarness();
    const store = testModelChoiceStore(() => 'owner');
    const pendingSwitches = createPendingAgentSwitchRegistry(store);
    let running = false;
    const deps: Partial<MakerSessionAgentSwitchHandlerDeps> = {
      pendingSwitches,
      withSessionLock: withSendToSessionLock,
      createBatchGuard: (_event, id, snapshot) => batchPermissionGuard(id, snapshot, {
        operation: 'model', owner: () => expected, busy: () => running || !!pendingSwitches.get(id),
        runtimeGeneration: () => state === 'runtime changed' ? 1 : 0,
      }),
      getSessionRow: async (id: string) => {
        expect(hasSendToSessionLock(id)).toBe(true);
        if (state === 'running') running = true;
        if (state === 'bound during switch') bound = true;
        if (state === 'changed') db.exec("UPDATE sessions SET model = 'newer'");
        return { id, ...expected, status: 'active', agentDeviceId: null, remoteHostId: null, sdkSessionId: null, orcaRole: null };
      },
      getLiveSession: () => ({ isTurnRunning: () => running }),
      log: { info: vi.fn(), warn: vi.fn() },
    };
    const takeover = vi.fn();
    registerMakerSessionAgentSwitchHandler(ipc, deps as MakerSessionAgentSwitchHandlerDeps, takeover);
    if (state === 'paused') savePausedQueue();
    const batchExpected = state === 'stale' ? { ...expected, model: 'stale' } : expected;
    const result = ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, 'task', 'pi', 'next', 'local', undefined, undefined,
      { batchExpected });
    if (state === 'idle') {
      await expect(result).resolves.toMatchObject({ deferred: true });
      expect(pendingSwitches.get('task')?.model).toBe('next');
      expect((await store.read('task'))?.choice.kind).toBe('manual');
    } else {
      await expect(result).rejects.toMatchObject({ code: state === 'running' ? 'SESSION_RUNNING' : 'PRECONDITION_FAILED' });
      if (state === 'stale' || state === 'paused' || state === 'bound') expect(takeover).not.toHaveBeenCalled();
      if (bound) {
        expect(readBinding).toHaveBeenCalledWith('task', { repair: false });
        expect(hasSendToSessionLock('task')).toBe(false);
      }
      expect(pendingSwitches.get('task')).toBeUndefined();
      expect(await store.read('task')).toBeNull();
    }
  });

  it.each(["model = 'other'", "pending_model_choice = '{}'", "active_turn_started_at = 12", "status = 'archived'"])(
    'rejects stale configuration before mutation and inside the worker transaction: %s', async mutation => {
      const task = fixture();
      task.setPermissionMode.mockImplementationOnce(async (_mode, check) => {
        check?.();
        db.exec('UPDATE sessions SET ' + mutation);
      });
      await expect(task.commit()).rejects.toThrow();
      expect(task.setPermissionMode).toHaveBeenLastCalledWith('ask');
      expect(task.stored()).toBe('ask');
      task.setPermissionMode.mockClear();
      await expect(task.commit()).rejects.toThrow();
      expect(task.setPermissionMode).not.toHaveBeenCalled();
      expect(task.patched).not.toHaveBeenCalled();
    },
  );
});
