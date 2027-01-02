import { beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({
  rows: [] as Array<{ workingDir?: string; status: string; source: string | null }>,
  accountChanged: false,
  prepare: vi.fn(),
  resolveRepo: vi.fn(),
  removeWorktreeForSession: vi.fn(async () => undefined),
  recycle: vi.fn(async () => undefined),
  broadcast: vi.fn(),
}));

vi.mock('../../localDb/schema.js', () => ({ sessions: { workingDir: 'workingDir', status: 'status', source: 'source', id: 'id' } }));
vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastWorktreeChanged: h.broadcast, recycleSessionWorktreeForStatusChange: h.recycle }));
vi.mock('../../maker-ipc/handoffWorktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../maker-ipc/handoffWorktree.js')>()),
  prepareTaskWorktree: h.prepare,
  resolveHandoffBaseRepo: h.resolveRepo,
}));
vi.mock('../../worktree/index.js', () => ({
  resolveExplicitSourceRef: vi.fn(),
  resolveFreshSourceBranch: vi.fn(),
  WorktreeManager: {
    getForSession: vi.fn(), listAll: vi.fn(), detectCwd: vi.fn(), suggestName: vi.fn(), listBranches: vi.fn(), revParseCommit: vi.fn(),
    createWorktree: vi.fn(), removeWorktreeForSession: h.removeWorktreeForSession,
  },
}));
vi.mock('../createProject.js', () => ({
  withLocalProjectContext: async (_id: string, run: (context: unknown) => Promise<unknown>) => run({
    client: { drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => (h.rows.length ? [h.rows.shift()] : []) }) }) }) } },
    assertCurrent: () => { if (h.accountChanged) throw new Error('account changed'); },
  }),
}));

import { createTaskWorktreeHost } from '../createTaskWorktree.js';

const meta = { path: '/wt', branch: 'b', baseRepo: '/repo', sourceBranch: 'main' };

describe('create_task_worktree compensation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.accountChanged = false;
    h.prepare.mockResolvedValue({ ok: true, created: true, meta });
    h.resolveRepo.mockImplementation(async (_deps, _session, dir: string) => ({ baseRepo: dir }));
  });

  it.each([
    { first: { baseRef: 'next' }, second: { baseRef: 'stable' } },
    { first: {}, second: { baseRef: 'next' } },
    { first: { repoDir: '/repo' }, second: { repoDir: '/other' } },
    { first: {}, second: { repoDir: '/other' } },
  ])('never shares a creation result with a conflicting request $first / $second', async ({ first, second }) => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'active', source: null }];
    const create = createTaskWorktreeHost();
    const [original, conflicting] = await Promise.all([
      create({ callerSessionId: 's1', ...first }),
      create({ callerSessionId: 's1', ...second }),
    ]);
    expect(original).toMatchObject({ ok: true, created: true });
    expect(conflicting).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
  });

  it('shares a single creation for matching requests, including an explicit path to the default repository', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'active', source: null }];
    const create = createTaskWorktreeHost();
    const request = { callerSessionId: 's1', baseRef: 'main' };
    const [first, repeated, explicit] = await Promise.all([create(request), create(request), create({ ...request, repoDir: '/repo' })]);
    expect(first).toMatchObject({ ok: true, created: true });
    expect(repeated).toEqual(first);
    expect(explicit).toEqual(first);
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
  });

  it.each([
    { resolved: '/repo', shared: true },
    { resolved: '/other', shared: false },
    { resolved: null, shared: false },
  ])('checks the implicit directory against the actual repository when it resolves to $resolved', async ({ resolved, shared }) => {
    const caller = { workingDir: '/project/subdir', status: 'active', source: null };
    h.rows = [caller, caller, { status: 'active', source: null }];
    h.resolveRepo.mockResolvedValueOnce({ baseRepo: resolved });
    const create = createTaskWorktreeHost();
    const [original, implicit] = await Promise.all([
      create({ callerSessionId: 's1', repoDir: '/repo' }),
      create({ callerSessionId: 's1' }),
    ]);
    expect(h.resolveRepo).toHaveBeenCalledWith(expect.anything(), undefined, caller.workingDir);
    expect(original).toMatchObject({ ok: true, created: true });
    expect(implicit).toEqual(shared ? original : expect.objectContaining({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' }));
    expect(h.prepare).toHaveBeenCalledTimes(1);
  });

  const repo = path.resolve('repo');
  const other = path.resolve('other');

  it.each([
    { workingDir: repo, repoDir: undefined, otherRepoDir: other },
    { workingDir: other, repoDir: repo, otherRepoDir: undefined },
  ])('keeps the original checkout in flight when repo_dir changes from $repoDir to $otherRepoDir', async ({ workingDir, repoDir, otherRepoDir }) => {
    const caller = { workingDir, status: 'active', source: null };
    h.rows = [caller, ...(otherRepoDir === undefined ? [caller] : []), { status: 'active', source: null }];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.prepare.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return { ok: true, created: true, meta: { ...meta, baseRepo: repo } };
    });
    const create = createTaskWorktreeHost();
    const first = create({ callerSessionId: 's1', repoDir });
    await started.promise;
    const conflict = create({ callerSessionId: 's1', repoDir: otherRepoDir });
    const duplicate = create({ callerSessionId: 's1', repoDir });
    release.resolve();

    await expect(conflict).resolves.toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    expect(duplicate).toBe(first);
    await expect(first).resolves.toMatchObject({ ok: true, created: true, baseRepo: repo });
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
  });

  it('allows a different repository after creation fails', async () => {
    const caller = { workingDir: repo, status: 'active', source: null };
    h.rows = [caller, caller, { status: 'active', source: null }];
    h.prepare
      .mockResolvedValueOnce({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'Creation failed' })
      .mockResolvedValueOnce({ ok: true, created: true, meta: { ...meta, baseRepo: repo } });
    const create = createTaskWorktreeHost();
    await expect(create({ callerSessionId: 's1', repoDir: other })).resolves.toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    await expect(create({ callerSessionId: 's1', repoDir: repo })).resolves.toMatchObject({ ok: true, created: true, baseRepo: repo });
    expect(h.prepare).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ repoDir: repo }));
    expect(h.prepare).toHaveBeenCalledTimes(2);
  });

  it('keeps conflicting concurrent profile requests separate and reports the bound profile', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }];
    h.prepare.mockResolvedValueOnce({ ok: true, created: false, meta: { ...meta, sparseProfile: 'docs' } });
    const create = createTaskWorktreeHost();
    const first = create({ callerSessionId: 's1', sparseProfile: 'docs' });
    await expect(create({ callerSessionId: 's1', sparseProfile: 'other' })).resolves.toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    await expect(first).resolves.toMatchObject({ ok: true, sparseProfile: 'docs', created: false });
    expect(h.prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sparseProfile: 'docs' }));
  });

  it('rejects concurrent requests with a different baseRef or repoDir even without sparseProfile, while deduplicating normalized matches', async () => {
    const repoA = path.resolve('/repo-a');
    const repoB = path.resolve('/repo-b');
    let releaseFirst!: () => void;
    h.rows = [{ workingDir: repoA, status: 'active', source: null }, { status: 'active', source: null }];
    h.prepare.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseFirst = () => resolve({ ok: true, created: true, meta: { ...meta, baseRepo: repoA } });
      }),
    );
    const create = createTaskWorktreeHost();
    const first = create({ callerSessionId: 's-concurrent', repoDir: repoA });
    const sameNormalized = create({ callerSessionId: 's-concurrent', repoDir: `${repoA}${path.sep}` });
    const diffBase = create({ callerSessionId: 's-concurrent', repoDir: repoA, baseRef: 'qa-base-alpha' });
    const diffRepo = create({ callerSessionId: 's-concurrent', repoDir: repoB });

    await expect(diffBase).resolves.toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    await expect(diffRepo).resolves.toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    releaseFirst();
    const [firstResult, sameResult] = await Promise.all([first, sameNormalized]);
    expect(firstResult).toMatchObject({ ok: true, created: true, baseRepo: repoA });
    expect(sameResult).toEqual(firstResult);
    expect(h.prepare).toHaveBeenCalledTimes(1);
  });

  it('publishes the worktree while the task is still active', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'active', source: null }];
    h.prepare.mockResolvedValueOnce({ ok: true, created: true, meta, staleBaseReason: 'stale-remote-ref' });
    await expect(createTaskWorktreeHost()({ callerSessionId: 's1' })).resolves.toMatchObject({
      ok: true, worktreePath: '/wt', created: true, staleBaseReason: 'stale-remote-ref',
    });
    expect(h.recycle).not.toHaveBeenCalled();
    expect(h.broadcast).toHaveBeenCalledWith('s1');
  });

  it('reports a repository inside a system temporary folder and forwards multibox warnings', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'active', source: null }];
    h.prepare.mockResolvedValueOnce({
      ok: true,
      created: true,
      meta: {
        ...meta,
        baseRepo: path.join(os.tmpdir(), 'clone'),
        multiboxWarnings: ['Unity Client/Library/ left behind'],
      },
    });
    await expect(createTaskWorktreeHost()({ callerSessionId: 's5' })).resolves.toMatchObject({
      ok: true,
      temporaryLocation: true,
      multiboxWarnings: ['Unity Client/Library/ left behind'],
    });
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'active', source: null }];
    const plain = await createTaskWorktreeHost()({ callerSessionId: 's6' });
    expect(plain).not.toHaveProperty('temporaryLocation');
    expect(plain).not.toHaveProperty('multiboxWarnings');
  });

  it('runs the terminal recycle and reports failure when the task was archived meanwhile', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'archived', source: null }];
    await expect(createTaskWorktreeHost()({ callerSessionId: 's2' })).resolves.toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.recycle).toHaveBeenCalledWith('s2', 'archived');
    expect(h.broadcast).not.toHaveBeenCalled();
  });

  it('removes the new worktree when the task row is gone', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }];
    await expect(createTaskWorktreeHost()({ callerSessionId: 's3' })).resolves.toMatchObject({ ok: false });
    expect(h.recycle).toHaveBeenCalledWith('s3', 'deleted');
    expect(h.removeWorktreeForSession).toHaveBeenCalledWith('s3');
  });

  it('removes the new worktree when the account changed during creation', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }];
    h.prepare.mockImplementation(async () => { h.accountChanged = true; return { ok: true, created: true, meta }; });
    await expect(createTaskWorktreeHost()({ callerSessionId: 's4' })).rejects.toThrow('account changed');
    expect(h.removeWorktreeForSession).toHaveBeenCalledWith('s4');
  });

  it('leaves an existing binding alone', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }];
    h.prepare.mockResolvedValue({ ok: true, created: false, meta });
    await expect(createTaskWorktreeHost()({ callerSessionId: 's5' })).resolves.toMatchObject({ ok: true, created: false });
    expect(h.recycle).not.toHaveBeenCalled();
  });

  it('forwards the explicit base ref to the worktree preparation', async () => {
    h.rows = [{ workingDir: '/repo', status: 'active', source: null }, { status: 'active', source: null }];
    await createTaskWorktreeHost()({ callerSessionId: 's6', baseRef: 'release/2.x' });
    expect(h.prepare).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionId: 's6', baseRef: 'release/2.x' }),
    );
  });
});
