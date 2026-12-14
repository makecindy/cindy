import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import { rawGet } from '../../localDb/worker/opHandlers/rawGet.js';
import { run } from '../../localDb/worker/opHandlers/run.js';
import { promoteProjectQuery } from '../promoteProjectQuery.js';
import { registerPersistedInboxBinding } from '../inboxBinding.js';

let sqlite: Database.Database;
let owner: { client: { drizzle: ReturnType<typeof createDrizzleProxy> } } | undefined;
const afterRead = vi.fn();
const beforeWrite = vi.fn();
const prepare = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => owner }));
vi.mock('../../localDb/agentHandoffHistory.js', () => ({ listMessagesForAgentHandoff: async () => [{ text: 'previous' }] }));
vi.mock('../../maker-ipc/agentHandoff.js', () => ({ buildHandoffText: () => 'previous' }));
vi.mock('../../maker-ipc/handoffWorktree.js', () => ({ prepareHandoffWorktree: prepare }));

const from = '/scratch/2026-12-12/a';
const to = '/project/.cindy-worktrees/isolated';
let unregister: () => void;
let allowed: boolean;
function fixture(warm = true, workDir = from) {
  let session = warm ? { workDir, imProjectQuery: { requested: false } } : undefined;
  const close = vi.fn(async () => { session = undefined; return 'closed'; });
  const pending = { readGeneration: () => 1, set: vi.fn() };
  const activated = vi.fn();
  const beforeDiscard = vi.fn();
  const removed = vi.fn();
  const discard = vi.fn(async (directory: string, canRemove: () => Promise<boolean>) => {
    beforeDiscard();
    if (await canRemove()) removed(directory);
  });
  const controller = new AbortController();
  const run = (assertCurrent?: () => void) => promoteProjectQuery('a', controller.signal, {
    assertCurrent,
    maker: { getSession: () => session, closeSessionIfCurrent: close } as never,
    requestedDir: from, pending, discard, activated, worktree: () => ({} as never),
  });
  return { run, close, pending, activated, discard, beforeDiscard, removed, controller };
}

describe('regular task input after an IM project query', () => {
  beforeEach(() => {
    sqlite = new Database(':memory:');
    afterRead.mockReset();
    beforeWrite.mockReset();
    const proxy = (preSend?: () => void) => createDrizzleProxy({
      async send<T>(op: string, args: unknown) {
        if (op === 'run') {
          beforeWrite();
          preSend?.();
          return run(sqlite, args) as T;
        }
        if (op !== 'rawGet') throw new Error(`Unexpected operation: ${op}`);
        const row = rawGet(sqlite, args);
        afterRead();
        return row as T;
      },
    });
    const client = { drizzle: proxy(), drizzleWithPreSend: proxy };
    owner = { client };
    sqlite.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, project_dir TEXT,
      remote_host_id TEXT, worktree_path TEXT, sdk_session_id TEXT, updated_at INTEGER, status TEXT,
      source TEXT, workspace_kind TEXT, orca_role TEXT, orca_remote_lead TEXT, im_channel TEXT, im_bot_context_id TEXT,
      im_user_id TEXT, feishu_bot_app_id TEXT, feishu_open_id TEXT);
      INSERT INTO sessions (id,working_dir,project_dir,sdk_session_id,status,source,workspace_kind)
      VALUES ('a','/scratch/2026-12-12/a','/project','old','active','feishu','project');`);
    allowed = true;
    unregister = registerPersistedInboxBinding((id, location) => allowed && id === 'a' && location.projectDir === '/project');
    prepare.mockReset().mockResolvedValue({ ok: true, sessionId: 'a', meta: { path: to } });
  });
  afterEach(() => { unregister(); sqlite.close(); });
  const read = () => sqlite.prepare('SELECT * FROM sessions').get();

  it.each([true, false])('promotes only once and preserves history for a stale client retry (live %s)', async warm => {
    const h = fixture(warm);
    await expect(h.run()).resolves.toBe(to);
    expect(h.close).toHaveBeenCalledTimes(warm ? 1 : 0);
    expect(h.activated).toHaveBeenCalledWith({ workingDir: to, worktreePath: to, sdkSessionId: null });
    expect(h.pending.set).toHaveBeenCalledWith('a', 'previous', 1);
    expect(read()).toMatchObject({ working_dir: to, project_dir: '/project', worktree_path: to, sdk_session_id: null });
    await expect(h.run()).resolves.toBe(to);
    expect(prepare).toHaveBeenCalledOnce();
  });

  it('does not intercept queries already running in a managed project workspace', async () => {
    const h = fixture(true, to);
    await expect(h.run()).resolves.toBeUndefined();
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('does not require a database to send an ordinary message', async () => {
    owner = undefined;
    await expect(fixture(false).run()).resolves.toBeUndefined();
  });

  it('rejects an ancestor repository before choosing a branch or creating any checkout', async () => {
    prepare.mockImplementationOnce(async deps => deps.suggestName('/'));
    await expect(fixture().run()).rejects.toThrow('repository root');
    prepare.mockImplementationOnce(async deps => deps.createWorktree({ sessionId: 'a', baseRepo: '/' }));
    await expect(fixture().run()).rejects.toThrow('repository root');
    expect(read()).toMatchObject({ working_dir: from, worktree_path: null });
  });

  it('updates queued paths and handoff when stopped just after the durable bind', async () => {
    const h = fixture();
    h.pending.set.mockImplementationOnce(() => h.controller.abort());
    await expect(h.run()).rejects.toThrow();
    expect(h.pending.set).toHaveBeenCalledWith('a', 'previous', 1);
    expect(h.activated).toHaveBeenCalledOnce();
    expect(h.discard).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: to, worktree_path: to });
  });

  it.each(['desktop', 'review', 'plugin', 'bot'])('leaves a regular dated %s session alone', async source => {
    sqlite.prepare('UPDATE sessions SET source = ?').run(source);
    await expect(fixture(false).run()).resolves.toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('recognizes a persisted Slack channel on a desktop task after restart', async () => {
    sqlite.exec("UPDATE sessions SET source='desktop', im_channel='slack'");
    await expect(fixture(false).run()).resolves.toBe(to);
    expect(prepare).toHaveBeenCalledOnce();
  });

  it('keeps a bound query intact while the host cannot write, then promotes it after release', async () => {
    const h = fixture();
    await expect(h.run(() => { throw new Error('profile held'); })).rejects.toThrow('profile held');
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: from, worktree_path: null });
    await expect(h.run()).resolves.toBe(to);
  });

  it('does not close a live session when project permission is absent', async () => {
    allowed = false;
    const h = fixture();
    await expect(h.run()).rejects.toThrow();
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('does not interrupt a busy IM query', async () => {
    const h = fixture();
    h.close.mockImplementation(async () => 'busy');
    await expect(h.run()).rejects.toThrow('busy');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects a stale lookup even when the row already points to a checkout', async () => {
    sqlite.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ?').run(to, to);
    afterRead.mockImplementationOnce(() => { owner = undefined; });
    await expect(fixture(false).run()).rejects.toThrow('Project account changed');
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'revoke', 'reopen'])('checks for %s before the worker receives the write', async reason => {
    const h = fixture();
    beforeWrite.mockImplementationOnce(() => {
      if (reason === 'cancel') h.controller.abort();
      if (reason === 'revoke') allowed = false;
      if (reason === 'reopen' && owner) owner = { ...owner };
    });
    await expect(h.run()).rejects.toThrow();
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.removed).toHaveBeenCalledTimes(reason === 'reopen' ? 0 : 1);
    expect(read()).toMatchObject({ working_dir: from, worktree_path: null, sdk_session_id: 'old' });
  });

  it.each(['claimed', 'reopened'])('preserves the checkout when %s during cleanup', async reason => {
    const h = fixture();
    prepare.mockImplementationOnce(async () => {
      allowed = false;
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    h.beforeDiscard.mockImplementationOnce(() => {
      if (reason === 'claimed') sqlite.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ?').run(to, to);
      else afterRead.mockImplementationOnce(() => { owner = undefined; });
    });
    await expect(h.run()).rejects.toThrow('Project authorization changed');
    expect(h.discard).toHaveBeenCalledOnce();
    expect(h.removed).not.toHaveBeenCalled();
    if (reason === 'claimed') expect(read()).toMatchObject({ working_dir: to, worktree_path: to });
    else expect(owner).toBeUndefined();
  });

  it.each(['cancel', 'revoke', 'owner', 'moved'] as const)('does not bind on a late %s', async reason => {
    const h = fixture();
    prepare.mockImplementationOnce(async () => {
      if (reason === 'cancel') h.controller.abort();
      if (reason === 'revoke') allowed = false;
      if (reason === 'owner') owner = undefined;
      if (reason === 'moved') sqlite.exec("UPDATE sessions SET working_dir = '/other'");
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    await expect(h.run()).rejects.toThrow();
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.discard).toHaveBeenCalledTimes(reason === 'owner' ? 0 : 1);
    expect(h.removed).toHaveBeenCalledTimes(reason === 'owner' ? 0 : 1);
    expect(read()).toMatchObject({ worktree_path: null, sdk_session_id: 'old' });
  });

  it('does not use the main checkout if preparation fails and permits a retry', async () => {
    const h = fixture();
    prepare.mockResolvedValueOnce({ ok: false, message: 'Failed' });
    await expect(h.run()).rejects.toThrow('Failed');
    expect(read()).toMatchObject({ working_dir: from, worktree_path: null });
    await expect(h.run()).resolves.toBe(to);
  });
});
