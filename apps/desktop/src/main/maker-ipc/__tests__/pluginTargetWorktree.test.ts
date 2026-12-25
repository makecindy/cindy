import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { checkWorktreeBaseRefArg } from '../../worktree/sourceRef.js';
import { prepareHandoffWorktree as prepareWorktree } from '../handoffWorktree.js';
import { PluginTaskError } from '../pluginTaskService.js';

const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
const start = source.indexOf('    create: async (pluginId, project, taskId, title, route, guard, autoTitle, permissionMode');
const end = source.indexOf('    send: async (pluginId, taskId, clientId, text, guard, validateTarget, delivery', start);
if (start < 0 || end < 0) throw new Error('plugin target adapter create source not found');
const branch = source.slice(start, end).trim().replace(/,$/, '');
const js = ts.transpileModule(`return ({ ${branch} }).create;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const route = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: '', fastMode: false };

function fixture(options: {
  prepare?: (...args: Parameters<typeof prepareWorktree>) => Promise<unknown>;
  candidates?: () => Promise<Array<{ id: string }>>;
  guard?: () => void;
  createError?: Error;
} = {}) {
  const create = vi.fn(async () => { if (options.createError) throw options.createError; });
  const removeWorktreeForSession = vi.fn(async () => {});
  const worktreeManager = {
    getForSession: vi.fn(), listAll: vi.fn(), detectCwd: vi.fn(),
    suggestName: vi.fn(), listBranches: vi.fn(), revParseCommit: vi.fn(),
    createWorktreeForHandoff: vi.fn(), removeWorktreeForSession,
  };
  const prepareHandoffWorktree = vi.fn(options.prepare ?? (async (deps: { createId: () => string }) => ({
    ok: true, sessionId: deps.createId(), meta: { path: '/worktrees/task', baseRepo: '/repo' },
  })));
  const listPluginTargetCandidates = vi.fn(options.candidates ?? (async () => [{ id: '/repo' }]));
  const guard = vi.fn(options.guard ?? (() => {}));
  const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const deps = {
    checkWorktreeBaseRefArg, prepareHandoffWorktree, worktreeManager, handoffSourceResolvers: {},
    listPluginTargetCandidates, PluginTaskError, log,
    pluginTaskServiceForCurrentOwner: () => ({ create }),
  };
  const createTarget = new Function(...Object.keys(deps), js)(...Object.values(deps));
  return { createTarget, create, removeWorktreeForSession, prepareHandoffWorktree, listPluginTargetCandidates, guard, worktreeManager };
}

describe('plugin target managed worktree creation', () => {
  it('prepares a managed worktree and keeps the registered project as projectDir', async () => {
    const f = fixture();
    await f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true, baseRef: '  feature/base  ' });
    expect(f.prepareHandoffWorktree).toHaveBeenCalledOnce();
    const [deps, dispatcher, directory, opts] = f.prepareHandoffWorktree.mock.calls[0]! as unknown as [
      { createId: () => string; createWorktree: unknown }, string | undefined, string, unknown,
    ];
    expect(dispatcher).toBeUndefined();
    expect(directory).toBe('/repo');
    expect(opts).toEqual({ sourceRef: 'feature/base' });
    expect(deps.createId()).toBe('task-1');
    expect(deps.createWorktree).toBe(f.worktreeManager.createWorktreeForHandoff);
    expect(f.listPluginTargetCandidates).toHaveBeenCalledWith('project');
    expect(f.create).toHaveBeenCalledWith('plugin', {
      requestKey: 'target-project:task-1', title: 'Title', route,
    }, {
      taskId: 'task-1', workingDir: '/worktrees/task', projectDir: '/repo',
      worktreePath: '/worktrees/task', assertCurrent: f.guard,
    });
    expect(f.removeWorktreeForSession).not.toHaveBeenCalled();
  });

  it.each(['not-on-remote', 'fetch-failed', undefined])('returns the explicit base refresh outcome after creating the task: %s', async reason => {
    const f = fixture({
      prepare: (deps, dispatcher, directory, opts) => prepareWorktree({
        ...deps,
        resolveExplicitSource: async () => ({ sourceBranch: 'refs/remotes/origin/topic', fetched: !reason, reason }),
      }, dispatcher, directory, opts),
    });
    f.worktreeManager.detectCwd.mockResolvedValue({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo' });
    f.worktreeManager.suggestName.mockResolvedValue('task');
    f.worktreeManager.createWorktreeForHandoff.mockResolvedValue({ ok: true, meta: { path: '/worktrees/task' } });
    const result = await f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true, baseRef: 'origin/topic' });
    expect(f.worktreeManager.createWorktreeForHandoff).toHaveBeenCalledWith(expect.objectContaining({
      sourceBranch: 'refs/remotes/origin/topic',
    }));
    expect(f.create).toHaveBeenCalledOnce();
    expect(result).toEqual(reason ? { staleBaseReason: reason } : undefined);
  });

  it('prepares without a source ref when only useWorktree is requested', async () => {
    const f = fixture({ prepare: async () => ({
      ok: true, meta: { path: '/worktrees/task' }, staleBaseReason: 'fetch-failed',
    }) });
    await expect(f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true })).resolves.toBeUndefined();
    expect(f.prepareHandoffWorktree.mock.calls[0]?.[3]).toBeUndefined();
    expect(f.create).toHaveBeenCalledWith('plugin', expect.any(Object), expect.objectContaining({
      workingDir: '/worktrees/task', projectDir: '/repo',
    }));
  });

  it('reports WORKTREE_UNAVAILABLE and never falls back to the shared project directory', async () => {
    const f = fixture({ prepare: async () => ({ ok: false, message: 'not a git repository' }) });
    await expect(f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true, baseRef: 'feature/base' })).rejects.toMatchObject({
      code: 'WORKTREE_UNAVAILABLE', message: 'Could not create the worktree from base_ref "feature/base": not a git repository',
    });
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each(['not-on-remote', 'fetch-failed'])(
    'rejects an unrefreshed base (%s), removes the worktree, and does not create a task',
    async staleBaseReason => {
      const f = fixture({ prepare: async () => ({
        ok: true, sessionId: 'task-1', meta: { path: '/worktrees/task', baseRepo: '/repo' }, staleBaseReason,
      }) });
      await expect(f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
        { useWorktree: true, baseRef: 'origin/gone' })).rejects.toMatchObject({
        code: 'WORKTREE_UNAVAILABLE', message: `Could not refresh the worktree base "origin/gone": ${staleBaseReason}`,
      });
      expect(f.create).not.toHaveBeenCalled();
      expect(f.removeWorktreeForSession).toHaveBeenCalledWith('task-1');
    },
  );

  it('rolls back the checked-out worktree when authorization fails before creating the task', async () => {
    const guard = vi.fn(() => {
      if (guard.mock.calls.length >= 2) throw Object.assign(new Error('superseded'), { code: 'SUPERSEDED' });
    });
    const f = fixture({ guard });
    await expect(f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true })).rejects.toMatchObject({ code: 'SUPERSEDED' });
    expect(f.removeWorktreeForSession).toHaveBeenCalledWith('task-1');
    expect(f.create).not.toHaveBeenCalled();
  });

  it('rolls back the checked-out worktree when the target project disappears during checkout', async () => {
    const f = fixture({ candidates: async () => [{ id: '/other' }] });
    await expect(f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true })).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    expect(f.removeWorktreeForSession).toHaveBeenCalledWith('task-1');
    expect(f.create).not.toHaveBeenCalled();
  });

  it('rolls back the checked-out worktree when task creation fails', async () => {
    const createError = new Error('storage failed');
    const f = fixture({ createError });
    await expect(f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard, undefined, undefined,
      { useWorktree: true })).rejects.toBe(createError);
    expect(f.removeWorktreeForSession).toHaveBeenCalledWith('task-1');
  });

  it('creates independent managed directories for consecutive dispatches to the same project', async () => {
    const f = fixture({ prepare: async (deps: { createId: () => string }) => ({
      ok: true, sessionId: deps.createId(), meta: { path: `/worktrees/${deps.createId()}`, baseRepo: '/repo' },
    }) });
    await f.createTarget('plugin', '/repo', 'task-1', 'First', route, f.guard, undefined, undefined,
      { useWorktree: true, baseRef: 'main' });
    await f.createTarget('plugin', '/repo', 'task-2', 'Second', route, f.guard, undefined, undefined,
      { useWorktree: true, baseRef: 'main' });
    expect(f.create.mock.calls.map(call => (call as unknown[])[2])).toEqual([
      expect.objectContaining({ taskId: 'task-1', workingDir: '/worktrees/task-1', projectDir: '/repo', worktreePath: '/worktrees/task-1' }),
      expect.objectContaining({ taskId: 'task-2', workingDir: '/worktrees/task-2', projectDir: '/repo', worktreePath: '/worktrees/task-2' }),
    ]);
    expect(f.prepareHandoffWorktree.mock.calls.map(call => (call[3] as { sourceRef?: string } | undefined)?.sourceRef))
      .toEqual(['main', 'main']);
    expect(f.removeWorktreeForSession).not.toHaveBeenCalled();
  });

  it('keeps the existing project directory behavior without worktree options', async () => {
    const f = fixture();
    await f.createTarget('plugin', '/repo', 'task-1', 'Title', route, f.guard);
    expect(f.prepareHandoffWorktree).not.toHaveBeenCalled();
    expect(f.listPluginTargetCandidates).not.toHaveBeenCalled();
    expect(f.create).toHaveBeenCalledWith('plugin', {
      requestKey: 'target-project:task-1', title: 'Title', route,
    }, {
      taskId: 'task-1', workingDir: '/repo', assertCurrent: f.guard,
    });
    expect(f.removeWorktreeForSession).not.toHaveBeenCalled();
  });
});
