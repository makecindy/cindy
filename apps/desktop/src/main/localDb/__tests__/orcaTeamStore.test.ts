import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnedWorkerLedger, type LeadOwnedWorker } from '../../maker-ipc/orcaRemoteWorkerWorktreeCore.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../orcaTeamStore.desktop.js';
import { noteSessionClearBoundary } from '../../messagePersistBroadcaster.desktop.js';
import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient, getCurrentDbClientSnapshot } from '../client/current.js';
import { tx as runInprocTx } from '../worker/opHandlers/tx.js';
import { setSessionRouteLockImplementation } from '../sessionRouteLock.js';
import { setSessionRuntimeProjector } from '../mapper.js';
import { setSessionRuntimeCleanup } from '../sessionRuntimeCleanup.js';
import * as schema from '../schema.js';

const h = vi.hoisted(() => ({
  tapWindowBroadcast: vi.fn(),
  notifyAgentIslandSessionPatch: vi.fn(),
  runtimeCleanup: vi.fn(),
  compactSessionToolResultsBestEffort: vi.fn(
    async (_options: { client: DbClient; sessionId: string; assertCurrent?: () => void }): Promise<void> => undefined,
  ),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../agentIslandSessionPatch.js', () => ({
  notifyAgentIslandSessionPatch: h.notifyAgentIslandSessionPatch,
}));
vi.mock('../toolResultCompaction.js', () => ({
  compactSessionToolResultsBestEffort: h.compactSessionToolResultsBestEffort,
}));

describe('orcaTeamStore', () => {
  let currentClient: DbClient | null = null;
  let rawDb: Database.Database | null = null;

  beforeEach(() => {
    setSessionRuntimeCleanup(h.runtimeCleanup);
    setSessionRouteLockImplementation(null);
  });

  afterEach(async () => {
    setSessionRuntimeCleanup(null);
    setSessionRuntimeProjector(null);
    setSessionRouteLockImplementation(null);
    vi.clearAllMocks();
    if (currentClient) {
      clearCurrentDbClient(currentClient);
      currentClient = null;
    }
    rawDb?.close();
    rawDb = null;
  });

  it.each(['owner', 'cancel'] as const)('rejects a stale %s before role mutation', async reason => {
    const { setSessionOrcaRole } = await import('../orcaTeamStore.js');
    const client = createTestDbClient(); setCurrentDbClient(client, 'owner-a');
    await seedOrcaWorkers(client);
    const owner = getCurrentDbClientSnapshot()!;
    if (reason === 'owner') setCurrentDbClient(client, 'owner-b');
    const assertCurrent = () => { if (reason === 'cancel') throw new Error('cancelled attempt'); };
    const before = await client.queryOne('SELECT orca_role FROM sessions WHERE id = ?', ['lead-session-1']);
    await expect(setSessionOrcaRole('lead-session-1', 'worker', { owner, assertCurrent })).rejects.toThrow();
    expect(await client.queryOne('SELECT orca_role FROM sessions WHERE id = ?', ['lead-session-1'])).toEqual(before);
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('keeps an issued write in its original DB and suppresses its late broadcast', async () => {
    const { setSessionOrcaRole } = await import('../orcaTeamStore.js');
    const first = createTestDbClient(); setCurrentDbClient(first, 'owner-a');
    await seedOrcaWorkers(first);
    const firstRaw = rawDb!;
    const owner = getCurrentDbClientSnapshot()!;
    const second = createTestDbClient();
    await seedOrcaWorkers(second);
    try {
      const before = await second.queryOne('SELECT orca_role FROM sessions WHERE id = ?', ['lead-session-1']);
      const writing = setSessionOrcaRole('lead-session-1', 'worker', { owner });
      setCurrentDbClient(second, 'owner-b');
      await expect(writing).rejects.toThrow('REMOTE_AGENT_EXPIRED');
      expect(await first.queryOne('SELECT orca_role FROM sessions WHERE id = ?', ['lead-session-1'])).toEqual({ orca_role: 'worker' });
      expect(await second.queryOne('SELECT orca_role FROM sessions WHERE id = ?', ['lead-session-1'])).toEqual(before);
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.notifyAgentIslandSessionPatch).not.toHaveBeenCalled();
      await setSessionOrcaRole('lead-session-1', 'lead');
      expect(await second.queryOne('SELECT orca_role FROM sessions WHERE id = ?', ['lead-session-1'])).toEqual({ orca_role: 'lead' });
      expect(h.tapWindowBroadcast).toHaveBeenCalledTimes(1);
    } finally { firstRaw.close(); }
  });

  it.each(['team', 'stranded', 'single'])('rechecks %s archive authority after the existing route lock wait', async action => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    if (action === 'stranded') await client.exec('UPDATE orca_teams SET status = ?', ['completed']);
    let allowed = true;
    setSessionRouteLockImplementation(async (_id, task) => { allowed = false; return task(); });
    const assertCurrent = async () => { if (!allowed) throw Error('Revoked'); };
    const result = action === 'team' ? store.archiveWorkersByTeam('team-1', assertCurrent)
      : action === 'stranded' ? store.reconcileInactiveTeamWorkersForLead('lead-session-1', assertCurrent)
      : store.archiveSingleWorkerSession('worker-session-1', assertCurrent);
    await expect(result).rejects.toThrow('Revoked');
    expect(await client.queryOne('SELECT status FROM sessions WHERE id = ?', ['worker-session-1'])).toEqual({ status: 'active' });
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
  });

  it.each(['team', 'stranded'] as const)('still cleans up and broadcasts %s archived workers when lease revokes mid-tx under the same owner', async action => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    if (action === 'stranded') await client.exec('UPDATE orca_teams SET status = ?', ['completed']);
    let allowed = true;
    const events: string[] = [];
    setSessionRuntimeCleanup(sessionId => {
      h.runtimeCleanup(sessionId);
      events.push(`cleanup:${sessionId}`);
    });
    setSessionRouteLockImplementation(async (sessionId, task) => {
      events.push(`lock:${sessionId}:start`);
      const out = await task();
      events.push(`lock:${sessionId}:end`);
      return out;
    });
    const originalTx = client.tx;
    client.tx = (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      preSend?.();
      const ids = await originalTx(name, args, transferList);
      allowed = false;
      return ids;
    }) as DbClient['tx'];
    const check = () => { if (!allowed) throw new Error('Lease revoked mid-tx'); };
    const result = action === 'team'
      ? store.archiveWorkersByTeam('team-1', undefined, check)
      : store.reconcileInactiveTeamWorkersForLead('lead-session-1', undefined, check);
    await expect(result).rejects.toThrow('Lease revoked mid-tx');
    expect(await client.query<{ id: string; status: string }>(
      'SELECT id, status FROM sessions WHERE id IN (?, ?) ORDER BY id',
      ['worker-session-1', 'worker-session-2'],
    )).toEqual([
      { id: 'worker-session-1', status: 'archived' },
      { id: 'worker-session-2', status: 'archived' },
    ]);
    expect(events).toEqual([
      'lock:worker-session-1:start',
      'lock:worker-session-2:start',
      'cleanup:worker-session-1',
      'cleanup:worker-session-2',
      'lock:worker-session-2:end',
      'lock:worker-session-1:end',
    ]);
    expect(h.runtimeCleanup).toHaveBeenCalledTimes(2);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-1',
      patch: { status: 'archived' },
    });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-2',
      patch: { status: 'archived' },
    });
    expect(h.notifyAgentIslandSessionPatch).toHaveBeenCalledTimes(2);
    expect(h.compactSessionToolResultsBestEffort).not.toHaveBeenCalled();
  });

  it.each(['team', 'stranded'] as const)('keeps tool_result messages byte-for-byte intact in SQLite when %s archive loses lease mid-tx or during drainWrites', async action => {
    const store = await import('../orcaTeamStore.js');
    const { compactSessionToolResults } = await import('../toolResultCompactionCore.js');
    for (const phase of ['mid-tx', 'during-drain', 'authorized'] as const) {
      h.compactSessionToolResultsBestEffort.mockReset();
      const client = createTestDbClient();
      const db = rawDb!;
      setCurrentDbClient(client, `owner-${action}-${phase}`);
      await seedOrcaWorkers(client);
      if (action === 'stranded') await client.exec('UPDATE orca_teams SET status = ?', ['completed']);
      db.exec(`
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE message_updates (n INTEGER PRIMARY KEY AUTOINCREMENT);
        CREATE TRIGGER count_message_updates AFTER UPDATE ON messages BEGIN
          INSERT INTO message_updates (n) VALUES (NULL);
        END;
      `);
      await client.exec('INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, ?, ?)', ['m1', 'worker-session-1', 'tool_result', 'ORIGINAL']);
      await client.exec('INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, ?, ?)', ['m2', 'worker-session-2', 'tool_result', 'ORIGINAL']);
      let allowed = true;
      let releaseDrain!: () => void;
      const drainGate = new Promise<void>(done => { releaseDrain = done; });
      let drainedCount = 0;
      const compactions: Array<Promise<void>> = [];
      const drainEntered = new Promise<void>(resolve => {
        h.compactSessionToolResultsBestEffort.mockImplementation(opts => {
          const run = compactSessionToolResults({
            ...opts,
            drainWrites: async () => {
              if (phase === 'during-drain') {
                drainedCount += 1;
                if (drainedCount === 2) resolve();
                await drainGate;
              }
            },
          });
          compactions.push(run);
          return run;
        });
      });
      const originalTx = client.tx;
      client.tx = (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
        preSend?.();
        const out = await originalTx(name, args, transferList);
        if (phase === 'mid-tx' && (name === 'orca.archiveWorkersByTeam' || name === 'orca.reconcileInactiveTeamWorkersForLead')) {
          allowed = false;
        }
        return out;
      }) as DbClient['tx'];
      const check = () => { if (!allowed) throw new Error(`Revoked:${phase}`); };
      const call = action === 'team'
        ? store.archiveWorkersByTeam('team-1', undefined, check)
        : store.reconcileInactiveTeamWorkersForLead('lead-session-1', undefined, check);
      try {
        if (phase === 'mid-tx') {
          await expect(call).rejects.toThrow('Revoked:mid-tx');
          expect(h.compactSessionToolResultsBestEffort).not.toHaveBeenCalled();
        } else {
          await expect(call).resolves.toEqual(['worker-session-1', 'worker-session-2']);
          if (phase === 'during-drain') {
            await drainEntered;
            allowed = false;
            releaseDrain?.();
          }
          await Promise.all(compactions);
        }
        const rows = await client.query<{ id: string; content: string }>('SELECT id, content FROM messages ORDER BY id');
        const [{ count }] = await client.query<{ count: number }>('SELECT COUNT(*) AS count FROM message_updates');
        if (phase === 'authorized') {
          expect(count).toBe(2);
          expect(rows.every(row => JSON.parse(row.content).type === 'tool_result_compacted')).toBe(true);
        } else {
          expect(count).toBe(0);
          expect(rows).toEqual([
            { id: 'm1', content: 'ORIGINAL' },
            { id: 'm2', content: 'ORIGINAL' },
          ]);
        }
      } finally {
        h.compactSessionToolResultsBestEffort.mockImplementation(async () => undefined);
        clearCurrentDbClient(client);
        currentClient = null;
        db.close();
        rawDb = null;
      }
    }
  });

  it.each(['team', 'stranded'] as const)('suppresses %s archive cleanup and broadcast when account owner switches mid-tx', async action => {
    const store = await import('../orcaTeamStore.js');
    const first = createTestDbClient();
    setCurrentDbClient(first, 'owner-a');
    await seedOrcaWorkers(first);
    if (action === 'stranded') await first.exec('UPDATE orca_teams SET status = ?', ['completed']);
    const firstRaw = rawDb!;
    const second = createTestDbClient();
    await seedOrcaWorkers(second);
    const originalTx = first.tx;
    first.tx = (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      preSend?.();
      const ids = await originalTx(name, args, transferList);
      setCurrentDbClient(second, 'owner-b');
      return ids;
    }) as DbClient['tx'];
    try {
      const result = action === 'team'
        ? store.archiveWorkersByTeam('team-1', undefined, () => {})
        : store.reconcileInactiveTeamWorkersForLead('lead-session-1', undefined, () => {});
      await expect(result).rejects.toThrow('Session owner changed');
      expect(await first.queryOne('SELECT status FROM sessions WHERE id = ?', ['worker-session-1'])).toEqual({ status: 'archived' });
      expect(await second.queryOne('SELECT status FROM sessions WHERE id = ?', ['worker-session-1'])).toEqual({ status: 'active' });
      expect(h.runtimeCleanup).not.toHaveBeenCalled();
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.notifyAgentIslandSessionPatch).not.toHaveBeenCalled();
      expect(h.compactSessionToolResultsBestEffort).not.toHaveBeenCalled();
    } finally {
      firstRaw.close();
    }
  });

  it('rolls back the original focus when a lead loses the target team', async () => {
    const { setWorkerFocus } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'owner');
    await seedOrcaWorkers(client);
    await setWorkerFocus('team-1', 'worker-1', 'lead-session-1');
    await expect(setWorkerFocus('team-1', 'worker-2', 'different-lead')).rejects.toThrow();
    expect(await client.query('SELECT id FROM orca_workers WHERE focused = 1')).toEqual([{ id: 'worker-1' }]);
    await client.exec("UPDATE orca_teams SET status = 'completed'");
    await expect(setWorkerFocus('team-1', 'worker-2', 'lead-session-1')).rejects.toThrow();
    expect(await client.query('SELECT id FROM orca_workers WHERE focused = 1')).toEqual([{ id: 'worker-1' }]);
  });

  it('requires a live relation for external role marks, including same-value requests', async () => {
    const client = createTestDbClient();
    await seedOrcaWorkers(client);
    const mark = (sessionId: string, role: 'worker' | 'lead') => client.tx('orca.markMemberRole', { sessionId, role });
    await expect(mark('lead-session-1', 'worker')).rejects.toThrow('PRECONDITION_FAILED');
    await expect(mark('worker-session-1', 'lead')).rejects.toThrow('PRECONDITION_FAILED');
    await expect(mark('missing', 'worker')).rejects.toThrow('PRECONDITION_FAILED');
    await client.exec("UPDATE sessions SET orca_role = NULL WHERE id = 'worker-session-1'");
    expect(await mark('worker-session-1', 'worker')).toEqual({ changed: true, lead: 'lead-session-1' });
    expect(await mark('worker-session-1', 'worker')).toEqual({ changed: false, lead: 'lead-session-1' });
    await client.exec("UPDATE orca_teams SET status = 'completed'");
    await expect(mark('worker-session-1', 'worker')).rejects.toThrow('PRECONDITION_FAILED');
  });

  it('preserves both the archive label and title on a stale edit', async () => {
    const { updateWorkerIdentity } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'owner');
    await seedOrcaWorkers(client);
    await client.exec("UPDATE orca_workers SET label = 'claimed' WHERE id = 'worker-2'");
    await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'worker-session-2'");
    const before = await client.query('SELECT * FROM orca_workers ORDER BY id');
    for (const [leadSessionId, previousRole] of [['other', 'developer'], ['lead-session-1', 'stale']]) {
      expect(await updateWorkerIdentity({ workerId: 'worker-1', leadSessionId, role: 'tester', label: 'claimed',
        previousLabel: null, previousRole })).toEqual({ ok: false, errorCode: 'NOT_FOUND' });
      expect(await client.query('SELECT * FROM orca_workers ORDER BY id')).toEqual(before);
    }
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('does not accept an old account’s roster note after a new account is installed', async () => {
    const { orcaTeamRosterNotes } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'old-account');
    await seedOrcaWorkers(client);
    const initial = await orcaTeamRosterNotes.plan('lead-session-1');
    expect(initial?.note).toContain('当前名单（尚未完整确认）及已确认成员的变化');
    setCurrentDbClient(client, 'new-account');
    initial!.accept();
    const restored = await orcaTeamRosterNotes.plan('lead-session-1');
    expect(restored?.note).toContain('worker-1');
    restored!.accept();
    await expect(orcaTeamRosterNotes.plan('lead-session-1')).resolves.toBeNull();
    await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'worker-session-1'");
    const removed = await orcaTeamRosterNotes.plan('lead-session-1');
    expect(removed?.note).toContain('不在名单里了：未命名成员（worker_id "worker-1"）');
    expect(removed?.note).toContain('当前团队共 1 位');
  });

  it('replays the roster after clearing the Lead context and drops older confirmations', async () => {
    const { orcaTeamRosterNotes } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    const leadId = 'lead-session-1';
    const initial = await orcaTeamRosterNotes.plan(leadId);
    initial!.accept();
    await expect(orcaTeamRosterNotes.plan(leadId)).resolves.toBeNull();

    const oldReceipt = await orcaTeamRosterNotes.captureReceipt(leadId);
    const inFlightRead = orcaTeamRosterNotes.captureReceipt(leadId);
    const clearedAt = Date.now();
    noteSessionClearBoundary(leadId, clearedAt);
    await expect(inFlightRead).resolves.toBeNull();
    oldReceipt!.confirmRoster([
      { workerId: 'worker-1', label: null, role: 'developer' },
      { workerId: 'worker-2', label: null, role: 'developer' },
    ], 'team-1');

    const restored = await orcaTeamRosterNotes.plan(leadId);
    expect(restored?.note).toContain('当前名单（尚未完整确认）');
    expect(restored?.note).toContain('worker-1');
    expect(restored?.note).toContain('worker-2');
    restored!.accept();

    noteSessionClearBoundary(leadId, clearedAt);
    await expect(orcaTeamRosterNotes.plan(leadId)).resolves.toBeNull();
  });

  it('updates worker identity and rewrites only the generated session title', async () => {
    const { updateWorkerIdentity } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await client.exec('UPDATE orca_workers SET role = ?, label = ? WHERE id = ?', [
      'developer',
      'developer-2',
      'worker-1',
    ]);
    await client.exec('UPDATE sessions SET title = ? WHERE id = ?', [
      'Worker · developer · developer-2',
      'worker-session-1',
    ]);

    await expect(
      updateWorkerIdentity({
        workerId: 'worker-1',
        role: 'reviewer',
        label: 'reviewer-2',
        previousRole: 'developer',
        previousLabel: 'developer-2',
      }),
    ).resolves.toEqual({ ok: true });

    await expect(
      client.queryOne('SELECT role, label FROM orca_workers WHERE id = ?', ['worker-1']),
    ).resolves.toEqual({ role: 'reviewer', label: 'reviewer-2' });
    await expect(
      client.queryOne('SELECT title FROM sessions WHERE id = ?', ['worker-session-1']),
    ).resolves.toEqual({ title: 'Worker · reviewer · reviewer-2' });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-1',
      patch: { title: 'Worker · reviewer · reviewer-2' },
    });
  });

  it('keeps a customized session title and rejects a duplicate label with zero side effects', async () => {
    const { updateWorkerIdentity } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await client.exec('UPDATE orca_workers SET role = ?, label = ? WHERE id = ?', [
      'developer',
      'developer-2',
      'worker-1',
    ]);
    await client.exec('UPDATE sessions SET title = ? WHERE id = ?', [
      'My custom title',
      'worker-session-1',
    ]);

    await expect(
      updateWorkerIdentity({
        workerId: 'worker-1',
        role: 'reviewer',
        label: 'reviewer-2',
        previousRole: 'developer',
        previousLabel: 'developer-2',
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      client.queryOne('SELECT title FROM sessions WHERE id = ?', ['worker-session-1']),
    ).resolves.toEqual({ title: 'My custom title' });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-1',
      patch: { title: 'Worker · reviewer · reviewer-2' },
    });

    await client.exec('UPDATE orca_workers SET label = ? WHERE id = ?', ['tester-2', 'worker-2']);
    await expect(
      updateWorkerIdentity({
        workerId: 'worker-1',
        role: 'reviewer',
        label: 'tester-2',
        previousRole: 'reviewer',
        previousLabel: 'reviewer-2',
      }),
    ).resolves.toEqual({ ok: false, errorCode: 'DUPLICATE_LABEL' });
    await expect(
      client.queryOne('SELECT role, label FROM orca_workers WHERE id = ?', ['worker-1']),
    ).resolves.toEqual({ role: 'reviewer', label: 'reviewer-2' });

    await client.exec("UPDATE sessions SET status = 'archived' WHERE id = ?", ['worker-session-2']);
    await expect(
      updateWorkerIdentity({
        workerId: 'worker-1',
        role: 'reviewer',
        label: 'Tester-2',
        previousRole: 'reviewer',
        previousLabel: 'reviewer-2',
      }),
    ).resolves.toEqual({ ok: true });
    await expect(client.query('SELECT id, label FROM orca_workers ORDER BY id')).resolves.toEqual([
      { id: 'worker-1', label: 'Tester-2' },
      { id: 'worker-2', label: 'tester-2~worker-2' },
    ]);
  });

  it('requires workerId and workerSessionId to match the same row when both are supplied', async () => {
    const { getWorkerLink } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);

    await expect(
      getWorkerLink({
        workerId: 'worker-1',
        workerSessionId: 'worker-session-2',
      }),
    ).resolves.toBeNull();

    await expect(
      getWorkerLink({
        workerId: 'worker-1',
        workerSessionId: 'worker-session-1',
      }),
    ).resolves.toMatchObject({
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      leadSessionId: 'lead-session-1',
      leadSession: {
        providerId: 'openai',
      },
    });
  });

  it('persists and clears an explicit team Worker permission across rereads', async () => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    const now = Date.now();
    await client.exec(
      'INSERT INTO sessions (id, title, agent_kind, orca_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['lead-team-perm', 'Lead', 'codex', 'lead', now, now],
    );

    const team = await store.createActiveTeam({ leadSessionId: 'lead-team-perm', workerPermissionMode: 'auto' });
    expect(team.workerPermissionMode).toBe('auto');
    expect((await store.getActiveTeamByLead('lead-team-perm'))?.workerPermissionMode).toBe('auto');

    await store.setTeamWorkerPermissionMode(team.id, 'bypassPermissions');
    expect((await store.getActiveTeamByLead('lead-team-perm'))?.workerPermissionMode).toBe('bypassPermissions');

    await store.setTeamWorkerPermissionMode(team.id, null);
    expect((await store.getActiveTeamByLead('lead-team-perm'))?.workerPermissionMode).toBeNull();
  });

  it('persists remote pending reports, bridged cursors and stop confirmation across rereads', async () => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await store.saveRemoteWorkerOpen('device-b', 'remote-1');
    expect(await store.listOrphanRemoteWorkerOpens()).toHaveLength(1);
    await store.setWorkerRemoteExecution('worker-1', { deviceId: 'device-b', remoteSessionId: 'remote-1' });
    expect(await store.listOrphanRemoteWorkerOpens()).toHaveLength(0);
    const pending = { clientIds: ['c-1'], baselineMessageId: 'old-reply' };
    await store.saveWorkerRemoteReport('worker-1', pending);
    expect(await store.getRemoteWorkerByProxySession('worker-session-1')).toMatchObject({ pendingReport: pending });
    const handoff = { ...pending, delivery: { clientId: 'lead-report-1', inputClientIds: ['c-1'],
      kind: 'automatic' as const, messageId: 'reply-1' } };
    const previous = { clientId: 'unknown-report', inputClientIds: ['c-1'], kind: 'manual' as const };
    const chainedHandoff = { ...handoff, delivery: { ...handoff.delivery, previous } };
    await store.saveWorkerRemoteReport('worker-1', chainedHandoff);
    expect(await store.getRemoteWorkerByProxySession('worker-session-1')).toMatchObject({ pendingReport: chainedHandoff });
    await store.saveWorkerRemoteReport('worker-1', null, 'reply-1');
    await store.markWorkerRemoteStopConfirmed('worker-1', 1234);
    expect(await store.getRemoteWorkerByProxySession('worker-session-1')).toMatchObject({ pendingReport: null,
      lastBridgedMessageId: 'reply-1', remoteStopConfirmedAt: 1234 });
  });

  it('commits remote report retirement and done status atomically', async () => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await store.setWorkerRemoteExecution('worker-1', { deviceId: 'device-b', remoteSessionId: 'remote-1' });
    const pending = { clientIds: ['c-1'], baselineMessageId: 'old-reply' };
    await store.updateWorkerStatus('worker-1', 'running');
    await store.saveWorkerRemoteReport('worker-1', pending);
    await client.exec(`CREATE TRIGGER reject_retirement BEFORE UPDATE OF pending_remote_report ON orca_workers
      WHEN NEW.pending_remote_report IS NULL BEGIN SELECT RAISE(ABORT, 'retirement failed'); END`);
    await expect(store.saveWorkerRemoteReport('worker-1', null, undefined, true)).rejects.toThrow('retirement failed');
    expect(await client.queryOne('SELECT status, pending_remote_report FROM orca_workers WHERE id = ?', ['worker-1']))
      .toEqual({ status: 'running', pending_remote_report: JSON.stringify(pending) });
    await client.exec('DROP TRIGGER reject_retirement');
    await store.saveWorkerRemoteReport('worker-1', null, undefined, true);
    expect(await client.queryOne('SELECT status, pending_remote_report FROM orca_workers WHERE id = ?', ['worker-1']))
      .toEqual({ status: 'done', pending_remote_report: null });
    expect(await store.getRemoteWorkerByProxySession('worker-session-1')).toMatchObject({ pendingReport: null });
  });

  it('does not classify an associated remote open as orphaned even if removing its intent was interrupted', async () => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await store.setWorkerRemoteExecution('worker-1', { deviceId: 'device-b', remoteSessionId: 'remote-1' });
    await store.saveRemoteWorkerOpen('device-b', 'remote-1');
    expect(await store.listOrphanRemoteWorkerOpens()).toHaveLength(0);
    await store.saveRemoteWorkerOpen('device-b', 'orphan-1');
    expect(await store.listOrphanRemoteWorkerOpens()).toEqual([expect.objectContaining({ remoteSessionId: 'orphan-1' })]);
  });

  it.each(['device-c', null, undefined])('retains the remote proxy Agent location %s across a Worker list refresh', async agentDeviceId => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await store.addRemoteWorker({ workerId: 'remote-worker', teamId: 'team-1', proxySessionId: 'remote-proxy',
      deviceId: 'device-b', remoteSessionId: 'remote-1', label: 'remote', role: 'developer',
      proxySession: { title: 'Remote', agentKind: 'codex', model: 'remote-model', effort: null,
        permissionMode: 'auto', fastMode: false,
        ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
      },
    });
    const workers = await store.listWorkersByLead('lead-session-1');
    expect(workers.find(worker => worker.id === 'remote-worker')).toMatchObject({
      session: { agentDeviceId: agentDeviceId ?? null },
      executionDevice: { deviceId: 'device-b', remoteSessionId: 'remote-1' },
    });
  });

  it('keeps a rolled-back remote Worker available for cleanup across database rereads', async () => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await store.saveRemoteWorkerOpen('device-b', 'remote-1');
    await store.addRemoteWorker({ workerId: 'worker-1', teamId: 'team-1', proxySessionId: 'worker-session-1',
      deviceId: 'device-b', remoteSessionId: 'remote-1', label: 'dev', role: 'developer' });
    expect(await store.listOrphanRemoteWorkerOpens()).toEqual([]);
    await store.removeWorker('worker-1');
    expect(await store.listActiveRemoteWorkers()).toEqual([]);
    expect(await store.listWorkersByLead('lead-session-1')).toHaveLength(1);
    expect(await store.listUnreleasedEndedRemoteWorkers()).toEqual([
      expect.objectContaining({ workerId: 'worker-1', deviceId: 'device-b', remoteSessionId: 'remote-1' }),
    ]);
    expect(await store.getWorkerRemoteReleaseState('worker-1')).toMatchObject({ removeAfterRelease: true });
    await store.markWorkerRemoteStopConfirmed('worker-1');
    await store.markWorkerRemoteReleased('worker-1');
    await store.removeWorker('worker-1');
    expect(await store.getRemoteWorkerByProxySession('worker-session-1')).toBeNull();
    expect(await store.listUnreleasedEndedRemoteWorkers()).toEqual([]);
  });

  it('notifies Agent Island when Orca archives worker sessions', async () => {
    const { archiveWorkersByTeam } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);

    await expect(archiveWorkersByTeam('team-1')).resolves.toEqual([
      'worker-session-1',
      'worker-session-2',
    ]);

    expect(
      await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM sessions WHERE id IN (?, ?) ORDER BY id',
        ['worker-session-1', 'worker-session-2'],
      ),
    ).toEqual([
      { id: 'worker-session-1', status: 'archived' },
      { id: 'worker-session-2', status: 'archived' },
    ]);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-1',
      patch: { status: 'archived' },
    });
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-2',
      patch: { status: 'archived' },
    });

    expect(h.notifyAgentIslandSessionPatch).toHaveBeenCalledWith('worker-session-1', {
      status: 'archived',
    });
    expect(h.notifyAgentIslandSessionPatch).toHaveBeenCalledWith('worker-session-2', {
      status: 'archived',
    });
    expect(h.runtimeCleanup).toHaveBeenCalledTimes(2);
    expect(h.runtimeCleanup).toHaveBeenCalledWith('worker-session-1');
    expect(h.runtimeCleanup).toHaveBeenCalledWith('worker-session-2');
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledTimes(2);
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith({
      client,
      sessionId: 'worker-session-1',
    });
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith({
      client,
      sessionId: 'worker-session-2',
    });
  });

  it('never archives or broadcasts a worker task that is already deleted', async () => {
    const { archiveWorkersByTeam } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);
    await client.exec('UPDATE sessions SET status = ? WHERE id = ?', [
      'deleted',
      'worker-session-2',
    ]);

    await expect(archiveWorkersByTeam('team-1')).resolves.toEqual(['worker-session-1']);
    await expect(
      client.queryOne<{ status: string }>('SELECT status FROM sessions WHERE id = ?', [
        'worker-session-2',
      ]),
    ).resolves.toEqual({ status: 'deleted' });
    expect(h.tapWindowBroadcast).not.toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 'worker-session-2',
      patch: { status: 'archived' },
    });
    expect(h.runtimeCleanup).not.toHaveBeenCalledWith('worker-session-2');
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledTimes(1);
  });

  it('reconciles only still-active workers from inactive teams', async () => {
    const { reconcileInactiveTeamWorkersForLead } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);
    await client.exec('UPDATE orca_teams SET status = ? WHERE id = ?', ['completed', 'team-1']);
    await client.exec('UPDATE sessions SET status = ? WHERE id = ?', [
      'deleted',
      'worker-session-2',
    ]);

    await expect(reconcileInactiveTeamWorkersForLead('lead-session-1')).resolves.toEqual([
      'worker-session-1',
    ]);
    await expect(
      client.query<{ id: string; status: string }>(
        'SELECT id, status FROM sessions WHERE id IN (?, ?) ORDER BY id',
        ['worker-session-1', 'worker-session-2'],
      ),
    ).resolves.toEqual([
      { id: 'worker-session-1', status: 'archived' },
      { id: 'worker-session-2', status: 'deleted' },
    ]);
    expect(h.runtimeCleanup).toHaveBeenCalledTimes(1);
    expect(h.runtimeCleanup).toHaveBeenCalledWith('worker-session-1');
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith({
      client,
      sessionId: 'worker-session-1',
    });
  });

  it('lists active and archived workers for a team while excluding deleted sessions and keeping listWorkersByLead active-only', async () => {
    const { listWorkersByLead, listWorkersByTeamIncludingArchived } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);
    const now = Date.now();
    await client.exec(
      'INSERT INTO sessions (id, title, agent_kind, orca_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['worker-session-3', 'Worker 3', 'claude-code', 'worker', 'deleted', now, now],
    );
    await client.exec(
      'INSERT INTO orca_workers (id, team_id, session_id, status, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['worker-3', 'team-1', 'worker-session-3', 'done', 'eval-3', now, now],
    );
    await client.exec('UPDATE sessions SET status = ? WHERE id = ?', ['archived', 'worker-session-1']);
    await client.exec('UPDATE orca_workers SET status = ?, label = ? WHERE id = ?', ['done', 'eval-1', 'worker-1']);
    await client.exec('UPDATE orca_workers SET label = ? WHERE id = ?', ['eval-2', 'worker-2']);

    const activeOnly = await listWorkersByLead('lead-session-1');
    expect(activeOnly.map((w) => w.id)).toEqual(['worker-2']);
    expect(activeOnly[0]?.archived).toBeUndefined();

    const withArchived = await listWorkersByTeamIncludingArchived('team-1');
    expect(withArchived.map((w) => ({ id: w.id, archived: w.archived ?? false }))).toEqual(
      expect.arrayContaining([
        { id: 'worker-1', archived: true },
        { id: 'worker-2', archived: false },
      ]),
    );
    expect(withArchived).toHaveLength(2);
    expect(withArchived.some((w) => w.id === 'worker-3')).toBe(false);

    await client.exec('UPDATE orca_teams SET status = ? WHERE id = ?', ['completed', 'team-1']);
    expect(await listWorkersByLead('lead-session-1')).toEqual([]);
    const endedTeamWorkers = await listWorkersByTeamIncludingArchived('team-1');
    expect(endedTeamWorkers).toHaveLength(2);
  });

  it('cleans archived worker runtime state before releasing route locks and broadcasting', async () => {
    const { archiveWorkersByTeam } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);

    const events: string[] = [];
    setSessionRuntimeCleanup((sessionId) => events.push(`cleanup:${sessionId}`));
    setSessionRouteLockImplementation(async (sessionId, task) => {
      events.push(`lock:${sessionId}:start`);
      const result = await task();
      events.push(`lock:${sessionId}:end`);
      return result;
    });
    h.tapWindowBroadcast.mockImplementation(() => {
      events.push('broadcast');
    });

    await archiveWorkersByTeam('team-1');

    expect(events).toEqual([
      'lock:worker-session-1:start',
      'lock:worker-session-2:start',
      'cleanup:worker-session-1',
      'cleanup:worker-session-2',
      'lock:worker-session-2:end',
      'lock:worker-session-1:end',
      'broadcast',
      'broadcast',
    ]);
  });

  it('cleans runtime state when a single worker is archived and skips deleted workers', async () => {
    const { archiveSingleWorkerSession } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);

    await archiveSingleWorkerSession('worker-session-1');
    expect(h.runtimeCleanup).toHaveBeenCalledWith('worker-session-1');
    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith({
      client,
      sessionId: 'worker-session-1',
    });

    h.runtimeCleanup.mockClear();
    h.compactSessionToolResultsBestEffort.mockClear();
    await client.exec('UPDATE sessions SET status = ? WHERE id = ?', [
      'deleted',
      'worker-session-2',
    ]);
    await archiveSingleWorkerSession('worker-session-2');
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    expect(h.compactSessionToolResultsBestEffort).not.toHaveBeenCalled();
  });

  it('compacts a worker task after removeWorker archives it', async () => {
    const { removeWorker } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);

    await removeWorker('worker-1');

    expect(h.compactSessionToolResultsBestEffort).toHaveBeenCalledWith({
      client,
      sessionId: 'worker-session-1',
    });
  });

  it('preserves Pi worker identity in Orca projections', async () => {
    const { listWorkersByLead } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);
    const workers = await listWorkersByLead('lead-session-1');

    expect(
      workers.find((worker) => worker.sessionId === 'worker-session-2')?.session.agentKind,
    ).toBe('pi');
  });

  it('returns complete active worker projections grouped by lead in one batch', async () => {
    const { listWorkersByLeads } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);
    const now = Date.now();
    await client.exec(
      'INSERT INTO sessions (id, title, agent_kind, orca_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['lead-session-2', 'Lead 2', 'codex', 'lead', now, now],
    );
    await client.exec(
      'INSERT INTO sessions (id, title, agent_kind, orca_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['worker-session-3', 'Worker 3', 'claude-code', 'worker', now, now],
    );
    await client.exec(
      'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['team-2', 'lead-session-2', 'active', now, now],
    );
    await client.exec(
      'INSERT INTO orca_workers (id, team_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['worker-3', 'team-2', 'worker-session-3', now, now],
    );

    const grouped = await listWorkersByLeads(['lead-session-1', 'lead-session-2', 'lead-empty']);

    expect(grouped['lead-session-1'].map((worker) => worker.id).sort()).toEqual([
      'worker-1',
      'worker-2',
    ]);
    expect(grouped['lead-session-2'].map((worker) => worker.id)).toEqual(['worker-3']);
    expect(grouped['lead-empty']).toEqual([]);
  });

  it('projects model sources and route bindings, including linked idle remote tasks only for their Lead', async () => {
    const { listWorkersByLead, attachRemoteWorkerModelIdentities } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    await client.exec('UPDATE sessions SET provider_id = ?, orca_remote_lead = ? WHERE id = ?', [
      'openai', JSON.stringify({ leadDeviceId: 'device-a', leadDeviceName: 'Lead', leadSessionId: 'lead-x',
        leadTitle: 'Remote Lead', workerLabel: 'researcher' }), 'worker-session-1',
    ]);
    setSessionRuntimeProjector(session => session.id === 'worker-session-1'
      ? { modelGroupBinding: { selection: { type: 'route', id: 'route-x' }, routeName: 'Research route', autoSwitch: true } }
      : {});
    const local = await listWorkersByLead('lead-session-1');
    expect(local.find(row => row.sessionId === 'worker-session-1')?.session).toMatchObject({
      providerId: 'openai', modelGroupRouteName: 'Research route',
    });
    const options = { summary: true, snapshotVersion: 2, orcaWorkerModelSessionIds: ['worker-session-1', 'worker-session-2'] };
    const result = await attachRemoteWorkerModelIdentities([], options, 'device-a');
    expect(result).toEqual([{ sessionId: 'worker-session-1', isTurnRunning: false,
      workerModelIdentity: expect.objectContaining({ providerId: 'openai', modelGroupRouteName: 'Research route' }) }]);
    expect(await attachRemoteWorkerModelIdentities([], options, 'device-b')).toEqual([]);
    expect(await attachRemoteWorkerModelIdentities([], options, undefined)).toEqual([]);
    setSessionRuntimeProjector(() => ({}));
    expect((await listWorkersByLead('lead-session-1')).find(row => row.sessionId === 'worker-session-1')?.session)
      .not.toHaveProperty('modelGroupRouteName');
  });

  it('executes worker status CAS updates and only rolls back idle acknowledgements', async () => {
    const { markWorkerIdleIfStatus, restoreWorkerDoneIfIdle } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');

    await seedOrcaWorkers(client);
    await client.exec('UPDATE orca_workers SET status = ? WHERE id = ?', ['done', 'worker-1']);

    await expect(markWorkerIdleIfStatus('worker-1', 'done')).resolves.toBe(true);
    await expect(markWorkerIdleIfStatus('worker-1', 'done')).resolves.toBe(false);
    await expect(restoreWorkerDoneIfIdle('worker-1')).resolves.toBe(true);
    await expect(restoreWorkerDoneIfIdle('worker-1')).resolves.toBe(false);
    await client.exec('UPDATE orca_workers SET status = ? WHERE id = ?', ['running', 'worker-2']);
    await expect(restoreWorkerDoneIfIdle('worker-2')).resolves.toBe(false);

    await expect(
      client.query<{ id: string; status: string; idle_since: number | null }>(
        'SELECT id, status, idle_since FROM orca_workers ORDER BY id',
      ),
    ).resolves.toEqual([
      { id: 'worker-1', status: 'done', idle_since: null },
      { id: 'worker-2', status: 'running', idle_since: null },
    ]);
  });

  it('requires failed-team cleanup even when the active roster hides surviving workers', async () => {
    const store = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    await seedOrcaWorkers(client);
    const lead = 'lead-session-1';
    await store.markTeamEnded('team-1', 'failed');
    await store.setSessionOrcaRole(lead, null);
    await expect(store.listWorkersByLead(lead)).resolves.toEqual([]);
    const confirmed = async () => (await store.getLocalTeamByLeadSession(lead))?.localWorkerCleanupConfirmed;
    expect(await confirmed()).toBeUndefined();
    await store.removeWorker('worker-1');
    await store.archiveSingleWorkerSession('worker-session-2');
    expect(await confirmed()).toBeUndefined();
    await store.removeWorker('worker-2');
    expect(await confirmed()).toBe(true);
    await expect(store.getTeamByLeadSession(lead)).resolves.not.toHaveProperty('localWorkerCleanupConfirmed');

    const now = Date.now();
    await client.exec(
      'INSERT INTO orca_worker_creation_reservations (id, team_id, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      ['pending', 'team-1', 'tester', now, now + 60_000],
    );
    expect(await confirmed()).toBeUndefined();
    await client.exec('UPDATE orca_worker_creation_reservations SET expires_at = ?', [now - 1]);
    expect(await confirmed()).toBe(true);
    await client.exec(
      "INSERT INTO sessions (id, orca_role, created_at, updated_at) SELECT 'unlinked', 'worker', created_at, updated_at FROM orca_teams WHERE id = ?",
      ['team-1'],
    );
    expect(await confirmed()).toBeUndefined();
    await store.archiveSingleWorkerSession('unlinked');
    expect(await confirmed()).toBe(true);
  });

  it('isOrphanedTeamInit:零 worker 且无存活 reservation 判孤儿;活租约或任意 worker 行则不判 (#3555)', async () => {
    const { isOrphanedTeamInit } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'test-user');
    const now = Date.now();
    const staleCreatedAt = now - 120_000;
    await client.exec(
      'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['team-young', 'lead-1', 'active', now, now],
    );
    await expect(isOrphanedTeamInit('team-young')).resolves.toBe(false);
    await client.exec(
      'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['team-orphan', 'lead-1', 'active', staleCreatedAt, staleCreatedAt],
    );
    await expect(isOrphanedTeamInit('team-orphan')).resolves.toBe(true);

    await client.exec(
      'INSERT INTO orca_worker_creation_reservations (id, team_id, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      ['resv-1', 'team-orphan', 'dev', now, now + 60_000],
    );
    await expect(isOrphanedTeamInit('team-orphan')).resolves.toBe(false);
    await client.exec(
      'UPDATE orca_worker_creation_reservations SET expires_at = ? WHERE id = ?',
      [now - 1, 'resv-1'],
    );
    await expect(isOrphanedTeamInit('team-orphan')).resolves.toBe(true);

    await client.exec(
      'INSERT INTO sessions (id, status, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ['ws-1', 'archived', now, now],
    );
    await client.exec(
      'INSERT INTO orca_workers (id, team_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['worker-1', 'team-orphan', 'ws-1', now, now],
    );
    await expect(isOrphanedTeamInit('team-orphan')).resolves.toBe(false);
  });

  it('hydrates local and remote Worker identities for activity replay from a cold database', async () => {
    const { ensureSessionFlagRegistryLoaded, isPersistedOrcaWorkerSessionSync } = await import('../sessionFlagRegistry.js');
    const { SessionActivityRelay } = await import('../../agent-island/sessionActivityRelay.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'owner-worker-activity');
    await seedOrcaWorkers(client);
    await client.exec(
      'UPDATE sessions SET orca_role = NULL, orca_remote_lead = ? WHERE id = ?',
      [JSON.stringify({ leadDeviceId: 'lead-device', leadSessionId: 'remote-lead' }), 'worker-session-2'],
    );
    await ensureSessionFlagRegistryLoaded();
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { isOrcaWorker: isPersistedOrcaWorkerSessionSync });
    try {
      for (const sessionId of ['worker-session-1', 'worker-session-2', 'lead-session-1']) {
        relay.replay([{
          sessionId, phase: 'completed', compactDetail: '', attention: true,
          startedAtMs: 1, lastActivityAtMs: 2, recordStatus: 'active',
          currentActionSummary: '', workflow: null, turnGeneration: null,
          gracefulStopState: 'none', source: 'live',
        }], emit);
      }
      expect(emit.mock.calls.map(([payload]) => [payload.sessionId, payload.attention])).toEqual([
        ['worker-session-1', false], ['worker-session-2', false], ['lead-session-1', true],
      ]);
    } finally {
      relay.dispose();
    }
  });

  it('persists hidden_at and marks hidden flag registry for hidden local and remote proxy Workers', async () => {
    const { addRemoteWorker } = await import('../orcaTeamStore.js');
    const { OwnerSessionStorage } = await import('../sessionStorageAdapter.js');
    const { isSessionHiddenSync, resetSessionFlagRegistryForTesting } = await import('../sessionFlagRegistry.js');
    resetSessionFlagRegistryForTesting();
    const client = createTestDbClient();
    setCurrentDbClient(client, 'owner-hidden-workers');
    await seedOrcaWorkers(client);
    const hiddenAt = 1700000000123;
    const storage = new OwnerSessionStorage({ db: () => client });
    await storage.create({
      id: 'local-hidden-worker',
      agentKind: 'codex',
      workDir: '/dialogues/lead/eval-runs/uuid-1',
      title: 'Worker · developer · eval-1',
      model: 'gpt-5.5',
      workspaceKind: 'dialogue',
      hiddenAt,
    });
    const localRow = await client.queryOne<{ hidden_at: number | null; workspace_kind: string }>(
      'SELECT hidden_at, workspace_kind FROM sessions WHERE id = ?',
      ['local-hidden-worker'],
    );
    expect(localRow).toEqual({ hidden_at: hiddenAt, workspace_kind: 'dialogue' });
    expect(isSessionHiddenSync('local-hidden-worker')).toBe(true);

    await addRemoteWorker({
      workerId: 'remote-hidden-w',
      teamId: 'team-1',
      proxySessionId: 'proxy-hidden-worker',
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-session-1',
      label: 'remote-hidden',
      role: 'developer',
      proxySession: {
        title: 'Worker · developer · remote-hidden',
        agentKind: 'codex',
        model: 'gpt-5.5',
        effort: 'high',
        permissionMode: 'auto',
        fastMode: false,
        hiddenAt,
      },
    });
    const proxyRow = await client.queryOne<{ hidden_at: number | null }>(
      'SELECT hidden_at FROM sessions WHERE id = ?',
      ['proxy-hidden-worker'],
    );
    expect(proxyRow).toEqual({ hidden_at: hiddenAt });
    expect(isSessionHiddenSync('proxy-hidden-worker')).toBe(true);
    resetSessionFlagRegistryForTesting();
  });

  it('finds a committed owned Worker using the original IDs after reopening a stale intent ledger', async () => {
    const { addRemoteWorker, reserveWorkerCreation, readOwnedRemoteWorkerRegistration } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'owner-a');
    await seedOrcaWorkers(client);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-committed-'));
    try {
      const file = path.join(root, 'ledger.json');
      const entry: LeadOwnedWorker = {
        sessionId: 'remote-owned', workerId: 'owned-worker', teamId: 'team-1', leadSessionId: 'lead-session-1',
        proxySessionId: 'owned-proxy', deviceId: 'desktop-target', label: 'dev', phase: 'opening', signature: 'request',
        ready: { sessionId: 'remote-owned', workerId: 'owned-worker', teamId: 'team-1', leadSessionId: 'lead-session-1',
          state: 'ready', branch: 'cindy/a', generation: 'generation',
          worker: { sessionId: 'remote-owned', workingDir: '/repo/checkout', agentKind: 'codex', model: 'model' } },
      };
      const ledger = createOwnedWorkerLedger(file, () => {});
      ledger.update(draft => { draft.lead[entry.sessionId] = entry; }, () => {});
      await reserveWorkerCreation({ reservationId: entry.workerId, teamId: entry.teamId, label: entry.label, hardLimit: 10, leaseMs: 60_000 });
      await addRemoteWorker({
        workerId: entry.workerId, teamId: entry.teamId, proxySessionId: entry.proxySessionId, deviceId: entry.deviceId,
        remoteSessionId: entry.sessionId, label: entry.label, role: 'developer',
        proxySession: { title: 'Worker', agentKind: 'codex', permissionMode: 'auto', model: 'model', effort: null, fastMode: false },
        ownedWorktree: { branch: 'cindy/a', leadSessionId: entry.leadSessionId, assertCurrent: () => {} },
      });
      await client.exec('UPDATE orca_workers SET label=? WHERE id=?', ['renamed', entry.workerId]);
      const recovered = createOwnedWorkerLedger(file, () => {}).read().lead[entry.sessionId]!;
      expect(recovered.phase).toBe('opening');
      await expect(readOwnedRemoteWorkerRegistration(recovered)).resolves.toBe('attached');
      await expect(readOwnedRemoteWorkerRegistration({ ...recovered, sessionId: 'other-target' })).resolves.toBe('changed');
      expect(await client.query('SELECT id FROM sessions WHERE id=?', [entry.proxySessionId])).toEqual([{ id: entry.proxySessionId }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('settles an owned remote Worker when its archived proxy session was deleted before release', async () => {
    const {
      addRemoteWorker,
      archiveWorkersByTeam,
      markTeamEnded,
      markWorkersStatusByTeam,
      readOwnedRemoteWorkerRegistration,
      reserveWorkerCreation,
      settleOwnedRemoteWorkerRegistration,
    } = await import('../orcaTeamStore.js');
    const client = createTestDbClient();
    setCurrentDbClient(client, 'owner-a');
    await seedOrcaWorkers(client);
    const entry: LeadOwnedWorker = {
      sessionId: 'remote-owned-del', workerId: 'owned-worker-del', teamId: 'team-1', leadSessionId: 'lead-session-1',
      proxySessionId: 'owned-proxy-del', deviceId: 'desktop-target', label: 'dev-del', phase: 'archiving', signature: 'request',
      ready: { sessionId: 'remote-owned-del', workerId: 'owned-worker-del', teamId: 'team-1', leadSessionId: 'lead-session-1',
        state: 'ready', branch: 'cindy/del', generation: 'generation',
        worker: { sessionId: 'remote-owned-del', workingDir: '/repo/checkout', agentKind: 'codex', model: 'model' } },
    };
    await reserveWorkerCreation({ reservationId: entry.workerId, teamId: entry.teamId, label: entry.label, hardLimit: 10, leaseMs: 60_000 });
    await addRemoteWorker({
      workerId: entry.workerId, teamId: entry.teamId, proxySessionId: entry.proxySessionId, deviceId: entry.deviceId,
      remoteSessionId: entry.sessionId, label: entry.label, role: 'developer',
      proxySession: { title: 'Worker', agentKind: 'codex', permissionMode: 'auto', model: 'model', effort: null, fastMode: false },
      ownedWorktree: { branch: 'cindy/del', leadSessionId: entry.leadSessionId, assertCurrent: () => {} },
    });
    await markTeamEnded(entry.teamId, 'completed');
    await markWorkersStatusByTeam(entry.teamId, 'done');
    await archiveWorkersByTeam(entry.teamId);

    rawDb!.exec(`
      CREATE TABLE IF NOT EXISTS shared_task_events (
        shared_task_id TEXT, session_id TEXT, revision INTEGER, kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
        PRIMARY KEY (shared_task_id, kind, revision)
      );
      CREATE TABLE IF NOT EXISTS mcp_app_view_states (session_id TEXT);
    `);
    await client.tx('sessions.setTerminalStatus', { sessionId: entry.proxySessionId, status: 'deleted' });
    h.tapWindowBroadcast.mockClear();

    await expect(readOwnedRemoteWorkerRegistration(entry)).resolves.toBe('archived');
    await expect(settleOwnedRemoteWorkerRegistration(entry, () => {})).resolves.toBeUndefined();

    expect(await client.queryOne('SELECT status FROM sessions WHERE id = ?', [entry.proxySessionId]))
      .toEqual({ status: 'deleted' });
    const worker = await client.queryOne<{
      status: string;
      remote_stop_confirmed_at: number | null;
      remote_released_at: number | null;
    }>('SELECT status, remote_stop_confirmed_at, remote_released_at FROM orca_workers WHERE id = ?', [entry.workerId]);
    expect(worker?.status).toBe('done');
    expect(worker?.remote_stop_confirmed_at).not.toBeNull();
    expect(worker?.remote_released_at).not.toBeNull();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionId: entry.proxySessionId }),
    );

    await client.exec('DELETE FROM sessions WHERE id = ?', [entry.proxySessionId]);
    await expect(settleOwnedRemoteWorkerRegistration(entry, () => {}))
      .rejects.toThrow('[PRECONDITION_FAILED] Worker proxy is unavailable');
  });

  function createTestDbClient(): DbClient {
    const dbHandle = new Database(':memory:');
    rawDb = dbHandle;
    dbHandle.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New Maker',
        title_source TEXT,
        im_channel TEXT,
        working_dir TEXT,
        project_dir TEXT,
        workspace_kind TEXT NOT NULL DEFAULT 'project',
        model TEXT NOT NULL DEFAULT 'gpt-5.4',
        scheduled_model_baseline TEXT,
        pending_model_choice TEXT,
        effort TEXT NOT NULL DEFAULT 'high',
        permission_mode TEXT NOT NULL DEFAULT 'ask',
        status TEXT NOT NULL DEFAULT 'active',
        sdk_session_id TEXT,
        total_token_usage INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        total_cost_usd_is_approximate INTEGER DEFAULT 0,
        total_cost_amount REAL NOT NULL DEFAULT 0,
        total_cost_currency TEXT,
        total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        context_window INTEGER NOT NULL DEFAULT 0,
        context_window_runtime INTEGER,
        fast_mode INTEGER NOT NULL DEFAULT 0,
        plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
        cleared_at INTEGER,
        pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, inbox_handled_at INTEGER,
        hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        user_send_at INTEGER,
        last_activity_at INTEGER,
        agent_kind TEXT NOT NULL DEFAULT 'codex',
        orca_role TEXT,
        parent_session_id TEXT,
        forked_at_message_id TEXT,
        worktree_path TEXT,
        source TEXT NOT NULL DEFAULT 'desktop',
        side_chat_promoted INTEGER NOT NULL DEFAULT 0,
        side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
        feishu_open_id TEXT,
        feishu_bot_app_id TEXT,
        im_bot_context_id TEXT,
        im_user_id TEXT,
        im_default_route TEXT,
        used_project_context INTEGER NOT NULL DEFAULT 0,
        codex_history_has_product_prompt INTEGER,
        codex_plan_json TEXT,
        extra_dirs TEXT NOT NULL DEFAULT '[]',
        writable_dirs TEXT NOT NULL DEFAULT '[]',
        remote_host_id TEXT,
        agent_device_id TEXT,
        orca_remote_lead TEXT,
        created_by_session TEXT,
        provider_id TEXT,
        active_turn_started_at INTEGER,
        active_turn_pid INTEGER,
        last_turn_ended_at INTEGER,
        last_turn_inbox_policy TEXT,
        list_preview TEXT,
        list_preview_role TEXT,
        list_message_count INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE bot_profiles (
        id TEXT PRIMARY KEY, display_name TEXT NOT NULL, avatar TEXT, avatar_color TEXT, status TEXT NOT NULL
      );
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL,
        role TEXT NOT NULL, profile_version INTEGER NOT NULL, route_key TEXT, created_at INTEGER NOT NULL, archived_at INTEGER
      );
      CREATE TABLE orca_worker_creation_reservations (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE orca_remote_opens (
        remote_session_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE orca_teams (
        id TEXT PRIMARY KEY,
        lead_session_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        worker_permission_mode TEXT,
        completed_at INTEGER,
        board_change_seq INTEGER NOT NULL DEFAULT 0,
        board_epoch INTEGER NOT NULL DEFAULT 1,
        peer_collab_disable_epoch INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE orca_workers (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        label TEXT,
        worktree_branch TEXT,
        role TEXT NOT NULL DEFAULT 'developer',
        focused INTEGER NOT NULL DEFAULT 0,
        idle_since INTEGER,
        execution_device_id TEXT,
        remote_session_id TEXT,
        last_bridged_message_id TEXT,
        remote_released_at INTEGER,
      pending_remote_report TEXT,
      remote_stop_confirmed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX uniq_orca_workers_team_label ON orca_workers (team_id, lower(label));
    `);
    const db = drizzle(dbHandle, { schema });
    const client: DbClient = {
      withMemberDatabase: task => task(dbHandle),
      query: async <T = unknown>(sql: string, params: unknown[] = []) =>
        dbHandle.prepare(sql).all(...params) as T[],
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
        dbHandle.prepare(sql).get(...params) as T | undefined,
      exec: async (sql, params = []) => dbHandle.prepare(sql).run(...params),
      tx: (async (name: string, args: unknown) =>
        runInprocTx(dbHandle, { name, args })) as DbClient['tx'],
      drizzle: db,
      vecAvailable: false,
      dispose: async () => {},
    };
    currentClient = client;
    return client;
  }
});

async function seedOrcaWorkers(client: DbClient): Promise<void> {
  const now = Date.now();
  await client.exec(
    'INSERT INTO sessions (id, title, agent_kind, orca_role, provider_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['lead-session-1', 'Lead', 'codex', 'lead', 'openai', now, now],
  );
  await client.exec(
    'INSERT INTO sessions (id, title, agent_kind, orca_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['worker-session-1', 'Worker 1', 'codex', 'worker', now, now],
  );
  await client.exec(
    'INSERT INTO sessions (id, title, agent_kind, orca_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['worker-session-2', 'Worker 2', 'pi', 'worker', now, now],
  );
  await client.exec(
    'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ['team-1', 'lead-session-1', 'active', now, now],
  );
  await client.exec(
    'INSERT INTO orca_workers (id, team_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ['worker-1', 'team-1', 'worker-session-1', now, now],
  );
  await client.exec(
    'INSERT INTO orca_workers (id, team_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ['worker-2', 'team-1', 'worker-session-2', now, now],
  );
}
