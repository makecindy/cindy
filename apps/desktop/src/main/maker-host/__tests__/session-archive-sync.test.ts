import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createSessionArchiveSync, prepareArchiveSessions, type ArchiveSessionRow } from '../session-archive-sync.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { setSessionRouteLockImplementation } from '../../localDb/sessionRouteLock.js';
import type { DbClient } from '../../localDb/client/DbClient.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  setSessionRouteLockImplementation(null);
  clearCurrentDbClient();
  vi.useRealTimers();
});

function fixture() {
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_kind TEXT, sdk_session_id TEXT,
    status TEXT, remote_host_id TEXT, agent_device_id TEXT, working_dir TEXT DEFAULT '/project', workspace_kind TEXT DEFAULT 'project',
    extra_dirs TEXT DEFAULT '["/reference"]', writable_dirs TEXT DEFAULT '["/output"]', updated_at INTEGER DEFAULT 1)`);
  const client = { query: async <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...params) as T[] };
  setCurrentDbClient(client as DbClient, 'owner');
  const sync = vi.fn(async (_input: { threadId: string; archived: boolean; remoteHostId?: string; assertCurrent(): void }) => {});
  const prepare = vi.fn(async (_rows: ArchiveSessionRow[]) => true);
  const warn = vi.fn();
  const assertCurrent = vi.fn();
  const canUseRemote = vi.fn(() => true);
  const coordinator = createSessionArchiveSync({
    capture: () => ({ client, assertCurrent }), prepare, sync, warn, canUseRemote, release: vi.fn(async () => {}),
  });
  cleanups.push(() => coordinator.stop());
  const insert = (
    id: string,
    kind = 'codex',
    status = 'archived',
    sdk = id,
    remote: string | null = null,
    agentDeviceId: string | null = null,
  ) => {
    db.prepare('INSERT INTO sessions(id,agent_kind,status,sdk_session_id,remote_host_id,agent_device_id) VALUES(?,?,?,?,?,?)')
      .run(id, kind, status, sdk, remote, agentDeviceId);
  };
  return { db, client, sync, prepare, warn, assertCurrent, canUseRemote, coordinator, insert };
}

describe('task archive projection', () => {
  it('rechecks an idle active handle without closing it', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('task', 'codex', 'active');
    const live = { getStatus: () => 'active', isTurnRunning: () => false, closeIfIdle: vi.fn(async () => true) };
    f.prepare.mockImplementation(rows => prepareArchiveSessions(rows, () => live));
    await f.coordinator.request();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.sync).toHaveBeenCalledTimes(2);
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ archived: false }));
    expect(live.closeIfIdle).not.toHaveBeenCalled();
  });

  it('defers running handles and closes idle archived handles before syncing', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('task');
    const live = { getStatus: () => 'active', isTurnRunning: vi.fn(() => true), closeIfIdle: vi.fn(async () => true) };
    f.prepare.mockImplementation(rows => prepareArchiveSessions(rows, () => live));
    await f.coordinator.request();
    expect(f.sync).not.toHaveBeenCalled();
    expect(live.closeIfIdle).not.toHaveBeenCalled();
    live.isTurnRunning.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(live.closeIfIdle).toHaveBeenCalledTimes(1);
    expect(f.sync).toHaveBeenCalledTimes(1);
  });

  it.each(['active', 'archived'])('periodically repairs native drift while Cindy stays %s', async status => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('task', 'codex', status);
    let nativeArchived = status !== 'archived';
    f.sync.mockImplementation(async input => { nativeArchived = input.archived; });
    await f.coordinator.request();
    expect(nativeArchived).toBe(status === 'archived');

    nativeArchived = !nativeArchived;
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(f.sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sync).toHaveBeenCalledTimes(2);
    expect(nativeArchived).toBe(status === 'archived');
    expect(f.db.prepare('SELECT status FROM sessions').get()).toEqual({ status });
  });

  it('backfills Codex, restores it, and preserves all three harnesses and directory scopes', async () => {
    const f = fixture();
    for (const kind of ['cc', 'codex', 'pi']) f.insert(kind, kind);
    const before = f.db.prepare('SELECT * FROM sessions ORDER BY id').all();
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'codex', archived: true }));
    expect(f.db.prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(before);
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
    f.db.prepare("UPDATE sessions SET status='active' WHERE id='codex'").run();
    await f.coordinator.request();
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'codex', archived: false }));
    expect(f.db.prepare('SELECT working_dir,extra_dirs,writable_dirs FROM sessions WHERE id=?').get('codex'))
      .toEqual({ working_dir: '/project', extra_dirs: '["/reference"]', writable_dirs: '["/output"]' });
  });

  it('backs off busy and failed records, then retries without repeating successful work', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('a'); f.insert('b');
    f.prepare.mockResolvedValueOnce(false);
    f.sync.mockRejectedValueOnce(new Error('offline'));
    await f.coordinator.request();
    expect(f.warn).toHaveBeenCalledWith(1);
    expect(f.sync).toHaveBeenCalledTimes(1);
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.sync).toHaveBeenCalledTimes(3);
  });

  it('protects active references sharing a thread, and keeps SSH identities separate', async () => {
    const f = fixture();
    f.insert('a', 'codex', 'archived', 'thread');
    f.insert('b', 'codex', 'active', 'thread');
    f.insert('c', 'codex', 'archived', 'thread', 'remote');
    f.insert('d', 'codex', 'deleted');
    f.canUseRemote.mockReturnValue(false);
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
    expect(f.sync).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread', archived: false }));
    f.canUseRemote.mockReturnValue(true);
    await f.coordinator.request();
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'thread', archived: true, remoteHostId: 'remote' }));
  });

  it('does not let an hourly pass that skipped an offline remote hide it until the next hour', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('c', 'codex', 'archived', 'thread', 'remote');
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
    f.canUseRemote.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(f.sync).toHaveBeenCalledTimes(1);
    f.canUseRemote.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sync).toHaveBeenCalledTimes(2);
  });

  it('stops a backfill when the owner changes', async () => {
    const f = fixture(); f.insert('a'); f.insert('b');
    f.sync.mockImplementationOnce(async () => { f.assertCurrent.mockImplementation(() => { throw new Error('changed'); }); });
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
  });

  it('skips remote-device and shared-provider Codex sessions while syncing local and SSH rows', async () => {
    const f = fixture();
    f.insert('remote-device', 'codex', 'archived', 't-remote', null, 'device-macbook');
    f.insert('shared-provider', 'codex', 'active', 't-shared', null, 'share:team-alpha');
    f.insert('local-null', 'codex', 'archived', 't-local-null', null, null);
    f.insert('local-blank', 'codex', 'archived', 't-local-blank', null, '   ');
    f.insert('ssh-task', 'codex', 'archived', 't-ssh', 'ssh-box', null);

    await f.coordinator.request();

    expect(f.warn).not.toHaveBeenCalled();
    expect(f.prepare).toHaveBeenCalledTimes(3);
    const preparedIds = f.prepare.mock.calls.flatMap(([rows]) => rows.map(row => row.id)).sort();
    expect(preparedIds).toEqual(['local-blank', 'local-null', 'ssh-task']);
    expect(f.sync).toHaveBeenCalledTimes(3);
    expect(f.sync).toHaveBeenCalledWith(expect.objectContaining({ threadId: 't-local-null', archived: true }));
    expect(f.sync).toHaveBeenCalledWith(expect.objectContaining({ threadId: 't-local-blank', archived: true }));
    expect(f.sync).toHaveBeenCalledWith(expect.objectContaining({ threadId: 't-ssh', archived: true, remoteHostId: 'ssh-box' }));
    expect(f.sync).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: 't-remote' }));
    expect(f.sync).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: 't-shared' }));
  });

  it('isolates local threads from coexisting remote-device rows and clears applied/deferred state on device transition', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('local-archived', 'codex', 'archived', 'shared-thread', null, null);
    f.insert('remote-active', 'codex', 'active', 'shared-thread', null, 'device-macbook');

    await f.coordinator.request();

    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.prepare.mock.calls[0]?.[0].map(row => row.id)).toEqual(['local-archived']);
    expect(f.sync).toHaveBeenCalledTimes(1);
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'shared-thread', archived: true }));

    f.db.prepare("UPDATE sessions SET agent_device_id = 'device-macbook' WHERE id = 'local-archived'").run();
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);

    f.db.prepare("UPDATE sessions SET agent_device_id = NULL WHERE id = 'local-archived'").run();
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(2);

    f.insert('flaky', 'codex', 'archived', 'flaky-thread', null, null);
    f.sync.mockRejectedValueOnce(new Error('offline'));
    await f.coordinator.request();
    expect(f.warn).toHaveBeenCalledTimes(1);
    expect(f.warn).toHaveBeenLastCalledWith(1);
    expect(f.sync).toHaveBeenCalledTimes(3);

    f.db.prepare("UPDATE sessions SET agent_device_id = 'share:team-alpha' WHERE id = 'flaky'").run();
    await f.coordinator.request();
    expect(f.warn).toHaveBeenCalledTimes(1);
    expect(f.sync).toHaveBeenCalledTimes(3);

    f.db.prepare("UPDATE sessions SET agent_device_id = NULL WHERE id = 'flaky'").run();
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(4);
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'flaky-thread', archived: true }));
    expect(f.warn).toHaveBeenCalledTimes(1);
  });

  it('skips syncing and clears stale applied state if agent_device_id switches to remote before lock re-query', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.insert('task', 'codex', 'archived', 'race-thread', null, null);
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(1);
    expect(f.prepare).toHaveBeenCalledTimes(1);

    let enteredLock!: () => void;
    const lockEntered = new Promise<void>(resolve => { enteredLock = resolve; });
    let releaseLock!: () => void;
    const lockGate = new Promise<void>(resolve => { releaseLock = resolve; });
    let interceptOnce = true;
    setSessionRouteLockImplementation(async (_sessionId, task) => {
      if (interceptOnce) {
        interceptOnce = false;
        enteredLock();
        await lockGate;
      }
      return task();
    });

    const recheck = vi.advanceTimersByTimeAsync(60 * 60_000);
    await lockEntered;
    f.db.prepare("UPDATE sessions SET agent_device_id = 'device-macbook' WHERE id = 'task'").run();
    releaseLock();
    await recheck;

    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.sync).toHaveBeenCalledTimes(1);
    expect(f.warn).not.toHaveBeenCalled();

    f.db.prepare("UPDATE sessions SET agent_device_id = NULL WHERE id = 'task'").run();
    await f.coordinator.request();
    expect(f.sync).toHaveBeenCalledTimes(2);
    expect(f.sync).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'race-thread', archived: true }));
    expect(f.warn).not.toHaveBeenCalled();
  });
});
