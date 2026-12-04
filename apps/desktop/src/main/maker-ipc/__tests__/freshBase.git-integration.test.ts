/** #13834: Real Git and handoff entry; a local default branch one commit ahead is the minimal failure.
 * Git-integration tier: mocked Git cannot verify ancestry or the created tree. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareHandoffWorktree, type HandoffWorktreeDeps } from '../handoffWorktree';
import { resolveFreshSourceBranch, resolveExplicitSourceRef } from '../../worktree/freshBase';
import '../../worktree/WorktreeManagerPorts.desktop';
import { createWorktree, detectCwd, listBranches } from '../../worktree/WorktreeManager';
import { app } from 'electron';
import type { WorktreeMeta } from '../../worktree/types';

const metadata = vi.hoisted(() => new Map<string, WorktreeMeta>());
vi.mock('../../worktree/worktreeStore', () => ({
  get: (id: string) => metadata.get(id),
  getAll: () => [...metadata.values()],
  getAllPaths: () => [...metadata.values()].map((m) => m.path),
  set: async (id: string, meta: WorktreeMeta) => {
    metadata.set(id, meta);
  },
  del: async (id: string) => {
    metadata.delete(id);
  },
}));
vi.mock('../../worktree/runtimeLeases', () => ({
  acquireWorktreeRuntimeLease: async () => ({}),
  recordWorktreeRuntimeLeaseChild: () => {},
  releaseWorktreeRuntimeLease: async () => {},
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
let dir = '';
afterEach(() => {
  vi.restoreAllMocks();
  metadata.clear();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

it.each(['ahead', 'equal', 'behind', 'diverged', 'feature', 'explicit', 'offline'] as const)(
  'creates the handoff worktree from the correct baseline: %s',
  async (scenario) => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-fresh-base-'));
    const remote = path.join(dir, 'remote.git');
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    git(dir, 'init', '--bare', '--initial-branch=main', remote);
    git(repo, 'init', '--initial-branch=main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    writeFileSync(path.join(repo, 'marker'), 'base');
    git(repo, 'add', 'marker');
    git(repo, 'commit', '-m', 'base');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-u', 'origin', 'main');
    const base = git(repo, 'rev-parse', 'HEAD');
    if (['ahead', 'diverged', 'feature', 'explicit', 'offline'].includes(scenario)) {
      if (scenario === 'feature') git(repo, 'checkout', '-b', 'feature');
      writeFileSync(path.join(repo, 'marker'), 'local-canary');
      git(repo, 'commit', '-am', 'local canary');
    }
    const local = git(repo, 'rev-parse', 'HEAD');
    let remoteHead = base;
    if (scenario === 'behind' || scenario === 'diverged') {
      const other = path.join(dir, 'other');
      git(dir, 'clone', remote, other);
      git(other, 'config', 'user.name', 'Test');
      git(other, 'config', 'user.email', 'test@example.invalid');
      writeFileSync(path.join(other, 'marker'), 'remote-canary');
      git(other, 'commit', '-am', 'remote canary');
      git(other, 'push');
      remoteHead = git(other, 'rev-parse', 'HEAD');
    }
    if (scenario === 'offline') git(repo, 'remote', 'set-url', 'origin', path.join(dir, 'missing'));
    vi.spyOn(app, 'getPath').mockReturnValue(dir);
    let target = '';
    const deps: HandoffWorktreeDeps = {
      getForSession: () => null,
      listAll: () => [],
      detectCwd,
      suggestName: async () => 'test',
      listBranches,
      resolveFreshSource: resolveFreshSourceBranch,
      resolveExplicitSource: resolveExplicitSourceRef,
      createId: () => 'test',
      createWorktree: async (req) => {
        const result = await createWorktree(req, { awaitFullCheckout: true });
        if (result.ok) target = result.meta.path;
        return result;
      },
    };
    const result = await prepareHandoffWorktree(
      deps,
      undefined,
      repo,
      scenario === 'explicit' ? { sourceRef: 'refs/remotes/origin/main' } : undefined,
    );
    expect(result.ok).toBe(true);
    const expected = ['ahead', 'offline'].includes(scenario) ? local : remoteHead;
    expect(git(target, 'rev-parse', 'HEAD')).toBe(expected);
    expect(readFileSync(path.join(target, 'marker'), 'utf8')).toBe(
      expected === local && local !== base
        ? 'local-canary'
        : expected === remoteHead && remoteHead !== base
          ? 'remote-canary'
          : 'base',
    );
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(local);
  },
  30_000,
);
