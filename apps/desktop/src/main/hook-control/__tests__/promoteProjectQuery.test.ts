import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import { rawGet } from '../../localDb/worker/opHandlers/rawGet.js';
import { run } from '../../localDb/worker/opHandlers/run.js';
import { promoteProjectQuery } from '../promoteProjectQuery.js';
import { bindHookWorktree } from '../bindHookWorktree.js';
import { registerPersistedInboxBinding } from '../inboxBinding.js';

let sqlite: Database.Database;
let owner: { client: Pick<DbClient, 'drizzle' | 'drizzleWithPreSend'> } | undefined;
let afterRead: (() => void) | undefined;
let beforeWrite: (() => void) | undefined;
const prepare = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => owner }));
vi.mock('../../localDb/agentHandoffHistory.js', () => ({ listMessagesForAgentHandoff: async () => [{ text: 'previous' }] }));
vi.mock('../../maker-ipc/agentHandoff.js', () => ({ buildHandoffText: () => 'previous' }));
vi.mock('../../maker-ipc/handoffWorktree.js', () => ({ prepareHandoffWorktree: prepare }));

const from = '/scratch/2026-12-12/a';
const to = '/project/.cindy-worktrees/isolated';
let unregister: () => void;
let allowed: boolean;
function fixture(warm: boolean | 'pi' = true, workDir = from, requestedDir = workDir) {
  let session = warm === 'pi' ? { workDir, agentKind: 'pi' }
    : warm ? { workDir, imProjectQuery: { requested: false } } : undefined;
  const close = vi.fn(async () => { session = undefined; return 'closed'; });
  const pending = { readGeneration: () => 1, set: vi.fn() };
  const activated = vi.fn();
  const beforeDiscard = vi.fn();
  const removed = vi.fn();
  const discard = vi.fn(async (directory: string, { canRemove }: { canRemove(): Promise<boolean> }) => {
    beforeDiscard();
    if (await canRemove()) removed(directory);
  });
  const controller = new AbortController();
  const run = (assertCurrent?: () => void) => promoteProjectQuery('a', controller.signal, {
    assertCurrent,
    maker: { getSession: () => session, closeSessionIfCurrent: close } as never,
    requestedDir, pending, discard, activated, worktree: () => ({} as never),
  });
  return { run, close, pending, activated, discard, beforeDiscard, removed, controller };
}

describe('regular task input after an IM project query', () => {
  beforeEach(() => {
    sqlite = new Database(':memory:');
    afterRead = beforeWrite = undefined;
    const proxy = (preSend?: () => void) => createDrizzleProxy({
      async send<R>(op: string, args?: unknown) {
        if (op === 'rawGet') {
          const row = rawGet(sqlite, args);
          await Promise.resolve();
          afterRead?.();
          return row as R;
        }
        if (op !== 'run') throw new Error(op);
        beforeWrite?.();
        preSend?.();
        return run(sqlite, args) as R;
      },
    });
    owner = { client: { drizzle: proxy(), drizzleWithPreSend: proxy } };
    sqlite.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, project_dir TEXT,
      remote_host_id TEXT, worktree_path TEXT, sdk_session_id TEXT, updated_at INTEGER, status TEXT,
      source TEXT, workspace_kind TEXT, orca_role TEXT, orca_remote_lead TEXT, im_channel TEXT, im_bot_context_id TEXT,
      im_user_id TEXT, feishu_bot_app_id TEXT, feishu_open_id TEXT);
      INSERT INTO sessions (id,working_dir,project_dir,sdk_session_id,status,source,workspace_kind)
      VALUES ('a','/scratch/2026-12-12/a','/project','old','active','feishu','project');`);
    allowed = true;
    unregister = registerPersistedInboxBinding((id, location) => allowed && id === 'a'
      && (location.requireExactWorkspaceRoot ? location.workingDir === '/project' : location.projectDir === '/project'));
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
    expect(h.pending.set).toHaveBeenCalledOnce();
    expect(h.activated).toHaveBeenCalledOnce();
  });

  it('does not infer a missing project from a live scratch directory', async () => {
    sqlite.exec('UPDATE sessions SET project_dir = NULL');
    const h = fixture();
    await expect(h.run()).rejects.toThrow('binding changed');
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('promotes a bound legacy hot query whose working directory is the project root', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    const h = fixture(true, '/project');
    await expect(h.run()).resolves.toBe(to);
    expect(h.close).toHaveBeenCalledOnce();
    expect(h.activated).toHaveBeenCalledWith({ workingDir: to, worktreePath: to, sdkSessionId: null });
    expect(read()).toMatchObject({ working_dir: to, project_dir: null, worktree_path: to, sdk_session_id: null });
    expect(prepare).toHaveBeenCalledOnce();
    expect(h.pending.set).toHaveBeenCalledOnce();
    expect(h.activated).toHaveBeenCalledOnce();
  });

  it('does not promote a legacy project root without its persisted inbox binding', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    allowed = false;
    const h = fixture(true, '/project');
    await expect(h.run()).rejects.toThrow('binding changed');
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: '/project', project_dir: null, worktree_path: null });
  });

  it('does not promote a nested repository under the authorized workspace root', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project/nested', project_dir = NULL");
    const h = fixture(true, '/project/nested');
    await expect(h.run()).rejects.toThrow('binding changed');
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each([
    ['/stale-project', '/project'],
    ['/project', '/stale-project'],
  ])('checks the live and requested directories against the legacy project (%s, %s)', async (live, requested) => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    const h = fixture(true, live, requested);
    await expect(h.run()).rejects.toThrow('binding changed');
    expect(h.close).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('leaves a legacy project-root row alone after the hot query has gone cold', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    const h = fixture(false, '/project');
    await expect(h.run()).resolves.toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: '/project', project_dir: null, worktree_path: null });
  });

  it.each(['failure', 'cancel'] as const)('keeps legacy isolation on a fresh send after a checkout %s', async reason => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    const h = fixture(true, '/project');
    prepare.mockImplementationOnce(async () => {
      if (reason === 'failure') return { ok: false, message: 'Failed' };
      h.controller.abort(new Error('cancelled'));
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    await expect(h.run()).rejects.toThrow(reason === 'failure' ? 'Failed' : 'cancelled');
    expect(h.close).toHaveBeenCalledOnce();
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.pending.set).not.toHaveBeenCalled();
    if (reason === 'cancel') expect(h.removed).toHaveBeenCalledWith(to);
    expect(read()).toMatchObject({ working_dir: '/project', project_dir: null, worktree_path: null, sdk_session_id: 'old' });
    const retry = fixture(false, '/project');
    await expect(retry.run()).resolves.toBe(to);
    expect(retry.close).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(retry.pending.set).toHaveBeenCalledWith('a', 'previous', 1);
    expect(read()).toMatchObject({ working_dir: to, worktree_path: to, sdk_session_id: null });
  });

  it('retries isolation after Pi skill preparation only when the matching runtime is idle', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    prepare.mockResolvedValueOnce({ ok: false, message: 'Failed' });
    await expect(fixture(true, '/project').run()).rejects.toThrow('Failed');

    const other = fixture('pi', '/other', '/project');
    await expect(other.run()).rejects.toThrow('binding changed');
    expect(other.close).not.toHaveBeenCalled();
    const retry = fixture('pi', '/project');
    retry.close.mockResolvedValueOnce('busy');
    await expect(retry.run()).rejects.toThrow('busy');
    expect(prepare).toHaveBeenCalledOnce();
    await expect(retry.run()).resolves.toBe(to);
    expect(retry.close).toHaveBeenCalledTimes(2);
    expect(retry.close).toHaveBeenLastCalledWith(
      expect.objectContaining({ workDir: '/project', agentKind: 'pi' }), 'runtime-refresh', { onlyIfIdle: true },
    );
    expect(retry.pending.set).toHaveBeenCalledWith('a', 'previous', 1);
    expect(read()).toMatchObject({ working_dir: to, worktree_path: to, sdk_session_id: null });
  });

  it.each(['project', 'grant'])('rechecks the %s at the write when retrying after Pi warm-up', async change => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    prepare.mockResolvedValueOnce({ ok: false, message: 'Failed' });
    await expect(fixture(true, '/project').run()).rejects.toThrow('Failed');
    const retry = fixture('pi', '/project');
    beforeWrite = () => {
      if (change === 'grant') allowed = false;
      else sqlite.exec("UPDATE sessions SET project_dir = '/project'");
    };
    await expect(retry.run()).rejects.toThrow(change === 'grant' ? 'authorization changed' : 'workspace changed');
    expect(retry.close).toHaveBeenCalledOnce();
    expect(retry.activated).not.toHaveBeenCalled();
    expect(retry.pending.set).not.toHaveBeenCalled();
    expect(retry.removed).toHaveBeenCalledWith(to);
    expect(read()).toMatchObject({
      working_dir: '/project', project_dir: change === 'grant' ? null : '/project', worktree_path: null, sdk_session_id: 'old',
    });
  });

  it('requires the original route and a current binding when retrying a failed legacy checkout', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    prepare.mockResolvedValueOnce({ ok: false, message: 'Failed' });
    await expect(fixture(true, '/project').run()).rejects.toThrow('Failed');
    allowed = false;
    await expect(fixture(false, '/project').run()).rejects.toThrow('binding changed');
    allowed = true;
    await expect(fixture(false, '/other').run()).rejects.toThrow('binding changed');
    sqlite.exec("UPDATE sessions SET im_bot_context_id = 'other'");
    await expect(fixture(false, '/project').run()).rejects.toThrow('binding changed');
    expect(prepare).toHaveBeenCalledOnce();
    expect(read()).toMatchObject({ working_dir: '/project', worktree_path: null, sdk_session_id: 'old' });
  });

  it('isolates legacy retries by database and clears the requirement after binding', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    const first = owner;
    prepare.mockResolvedValueOnce({ ok: false, message: 'Failed' });
    await expect(fixture(true, '/project').run()).rejects.toThrow('Failed');
    owner = { client: first!.client };
    await expect(fixture(false, '/project').run()).resolves.toBeUndefined();
    expect(prepare).toHaveBeenCalledOnce();
    owner = first;
    await expect(fixture(false, '/project', '').run()).resolves.toBe(to);
    await expect(fixture(false, to).run()).resolves.toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('clears a failed desktop checkout only after IM binds the legacy query to a worktree', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    prepare.mockResolvedValueOnce({ ok: false, message: 'Failed' });
    await expect(fixture(true, '/project').run()).rejects.toThrow('Failed');

    sqlite.exec("UPDATE sessions SET status = 'archived'");
    await expect(bindHookWorktree('a', '/project', '/project', to, () => {})).rejects.toThrow('workspace changed');
    sqlite.exec("UPDATE sessions SET status = 'active'");
    allowed = false;
    await expect(fixture(false, '/project').run()).rejects.toThrow('binding changed');
    allowed = true;

    await bindHookWorktree('a', '/project', '/project', to, () => {});
    const cold = fixture(false, to);
    await expect(cold.run()).resolves.toBeUndefined();
    expect(prepare).toHaveBeenCalledOnce();
    expect(cold.pending.set).not.toHaveBeenCalled();
    expect(cold.activated).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: to, worktree_path: to, sdk_session_id: null });
  });

  it('does not bind the legacy query if its project root changes during preparation', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    prepare.mockImplementationOnce(async () => {
      sqlite.exec("UPDATE sessions SET working_dir = '/other'");
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    const h = fixture(true, '/project');
    await expect(h.run()).rejects.toThrow('authorization changed');
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.pending.set).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: '/other', project_dir: null, worktree_path: null, sdk_session_id: 'old' });
    expect(h.removed).toHaveBeenCalledWith(to);
  });

  it('does not bind a legacy project root after its inbox binding changes during preparation', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    prepare.mockImplementationOnce(async () => {
      allowed = false;
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    const h = fixture(true, '/project');
    await expect(h.run()).rejects.toThrow('authorization changed');
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.pending.set).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: '/project', project_dir: null, worktree_path: null, sdk_session_id: 'old' });
    expect(h.removed).toHaveBeenCalledWith(to);
  });

  it('does not bind a legacy project root if project_dir changes before the conditional write', async () => {
    sqlite.exec("UPDATE sessions SET working_dir = '/project', project_dir = NULL");
    beforeWrite = () => sqlite.exec("UPDATE sessions SET project_dir = '/other'");
    const h = fixture(true, '/project');
    await expect(h.run()).rejects.toThrow('workspace changed');
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.pending.set).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: '/project', project_dir: '/other', worktree_path: null, sdk_session_id: 'old' });
    expect(h.removed).toHaveBeenCalledWith(to);
  });

  it.each(['owner', 'cancel'])('rechecks %s after a cold lookup before returning a stale path', async reason => {
    sqlite.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ?').run(to, to);
    const h = fixture(false);
    afterRead = () => {
      if (reason === 'owner') owner = undefined;
      else h.controller.abort(new Error('cancel'));
    };
    await expect(h.run()).rejects.toThrow(reason === 'owner' ? 'account changed' : 'cancel');
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(['revoke', 'project', 'remote'])('does not reuse a stale checkout after %s', async reason => {
    sqlite.prepare("UPDATE sessions SET working_dir = ?, worktree_path = ?, feishu_bot_app_id = 'app', feishu_open_id = 'user'")
      .run(to, to);
    if (reason === 'revoke') allowed = false;
    if (reason === 'project') sqlite.exec("UPDATE sessions SET project_dir = '/other'");
    if (reason === 'remote') sqlite.exec("UPDATE sessions SET remote_host_id = 'elsewhere'");
    await expect(fixture(false).run()).rejects.toThrow('authorization changed');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('refuses a connection change during checkout', async () => {
    prepare.mockImplementationOnce(async () => {
      sqlite.exec("UPDATE sessions SET feishu_bot_app_id = 'another'");
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    const h = fixture();
    await expect(h.run()).rejects.toThrow('authorization changed');
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.removed).toHaveBeenCalledWith(to);
  });

  it.each(['working_dir', 'worktree_path'])('preserves a checkout claimed via %s at bind time', async column => {
    const h = fixture();
    beforeWrite = () => sqlite.prepare('UPDATE sessions SET ' + column + ' = ?').run(to);
    await expect(h.run()).rejects.toThrow('workspace changed');
    expect(h.discard).toHaveBeenCalledOnce();
    expect(h.removed).not.toHaveBeenCalled();
    expect(h.activated).not.toHaveBeenCalled();
  });

  it('preserves a checkout if the account changes during the cleanup lookup', async () => {
    const h = fixture();
    beforeWrite = () => {
      sqlite.exec("UPDATE sessions SET status = 'archived'");
      afterRead = () => { owner = undefined; };
    };
    await expect(h.run()).rejects.toThrow('workspace changed');
    expect(h.discard).toHaveBeenCalledOnce();
    expect(h.removed).not.toHaveBeenCalled();
  });

  it.each(['revoke', 'owner', 'cancel', 'reopen'])('checks for %s when the queued write is dispatched', async reason => {
    const h = fixture();
    beforeWrite = vi.fn(() => {
      if (reason === 'revoke') allowed = false;
      if (reason === 'owner') owner = undefined;
      if (reason === 'cancel') h.controller.abort();
      if (reason === 'reopen' && owner) owner = { ...owner };
    });
    await expect(h.run()).rejects.toThrow();
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(h.activated).not.toHaveBeenCalled();
    expect(h.pending.set).not.toHaveBeenCalled();
    expect(h.removed).toHaveBeenCalledTimes(reason === 'owner' || reason === 'reopen' ? 0 : 1);
    expect(read()).toMatchObject({ working_dir: from, worktree_path: null, sdk_session_id: 'old' });
  });

  it('compares the original IM route in the conditional write', async () => {
    const h = fixture();
    beforeWrite = () => sqlite.exec("UPDATE sessions SET im_bot_context_id = 'other'");
    await expect(h.run()).rejects.toThrow('workspace changed');
    expect(h.activated).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ working_dir: from, worktree_path: null });
  });

  it('does not intercept queries already running in a managed project workspace', async () => {
    const h = fixture(true, to, from);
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
    await expect(h.run()).rejects.toMatchObject({ message: 'The project query is busy', code: 'SESSION_RUNNING' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('closes an idle live session when Windows backslash workDir differs from SQLite forward slashes', async () => {
    const winScratch = 'C:\\scratch\\2026-12-12\\a';
    const storedScratch = 'C:/scratch/2026-12-12/a';
    sqlite.prepare('UPDATE sessions SET working_dir = ?').run(storedScratch);
    let session: { workDir: string; imProjectQuery: { requested: boolean } } | undefined = {
      workDir: winScratch,
      imProjectQuery: { requested: false },
    };
    const close = vi.fn(async () => {
      session = undefined;
      return 'closed';
    });
    const pending = { readGeneration: () => 1, set: vi.fn() };
    const activated = vi.fn();
    const discard = vi.fn(async () => undefined);
    const result = await promoteProjectQuery('a', new AbortController().signal, {
      maker: { getSession: () => session, closeSessionIfCurrent: close } as never,
      requestedDir: winScratch,
      pending,
      discard,
      activated,
      worktree: () => ({} as never),
    });
    expect(result).toBe(to);
    expect(close).toHaveBeenCalledTimes(1);
    expect(activated).toHaveBeenCalledWith({ workingDir: to, worktreePath: to, sdkSessionId: null });
    expect(read()).toMatchObject({ working_dir: to, project_dir: '/project', worktree_path: to, sdk_session_id: null });
  });

  it('continues promoting if the live query closed concurrently before closeSessionIfCurrent returned', async () => {
    let session: { workDir: string; imProjectQuery: { requested: boolean } } | undefined = {
      workDir: from,
      imProjectQuery: { requested: false },
    };
    const close = vi.fn(async () => {
      session = undefined;
      return undefined;
    });
    const pending = { readGeneration: () => 1, set: vi.fn() };
    const activated = vi.fn();
    const discard = vi.fn(async () => undefined);
    const result = await promoteProjectQuery('a', new AbortController().signal, {
      maker: { getSession: () => session, closeSessionIfCurrent: close } as never,
      requestedDir: from,
      pending,
      discard,
      activated,
      worktree: () => ({} as never),
    });
    expect(result).toBe(to);
    expect(close).toHaveBeenCalledTimes(1);
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it.each(['claimed', 'reopened'])('preserves the checkout when %s during cleanup', async reason => {
    const h = fixture();
    prepare.mockImplementationOnce(async () => {
      allowed = false;
      return { ok: true, sessionId: 'a', meta: { path: to } };
    });
    h.beforeDiscard.mockImplementationOnce(() => {
      if (reason === 'claimed') sqlite.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ?').run(to, to);
      else afterRead = () => { owner = undefined; };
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
