import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const deleteRefMock = vi.fn();
const listRefsMock = vi.fn();
const gitExecMock = vi.fn();

type RepoBehavior = { repoRoot: string; insideWorktree?: boolean } | 'non-git' | Error;
const repoByCwd = new Map<string, RepoBehavior>();
let defaultRepoBehavior: RepoBehavior = { repoRoot: '/repo' };

const selectQueue: Array<unknown[] | Error> = [];
let getDbClientError: Error | null = null;

vi.mock('../git-snapshot/savepointRefs', () => ({
  SAVEPOINT_ABORT_KILL_GRACE_MS: 200,
  deleteSavepointRef: (...args: unknown[]) => deleteRefMock(...args),
  listSavepointRefs: (...args: unknown[]) => listRefsMock(...args),
}));

vi.mock('../worktree/gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worktree/gitExec')>();
  return {
    ...actual,
    gitExec: (...args: unknown[]) => gitExecMock(...args),
  };
});

vi.mock('../localDb/client/current', () => ({
  getDbClient: () => {
    if (getDbClientError) throw getDbClientError;
    return {
      drizzle: {
        select: () => ({
          from: () => ({
            where: () => {
              const next = selectQueue.shift();
              if (next === undefined) return [];
              if (next instanceof Error) throw next;
              return next;
            },
          }),
        }),
      },
    };
  },
}));

import { reconcileSavepointRefsForDeletedSessions } from '../git-snapshot/savepointCleanup';
import { GitExecError } from '../worktree/gitExec';

let tempRoot: string;
let tempSeq = 0;

beforeAll(() => {
  tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-savepoint-cleanup-')));
});

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function makeExistingDir(label: string): string {
  const dir = path.join(tempRoot, `${label}-${++tempSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function installGitExecImpl(): void {
  gitExecMock.mockImplementation(async (args: readonly string[], cwd: string) => {
    const behavior = repoByCwd.get(cwd) ?? defaultRepoBehavior;
    if (behavior instanceof Error) throw behavior;
    if (behavior === 'non-git') throw new Error('fatal: not a git repository');
    if (
      args.includes('--show-toplevel') &&
      args.includes('--git-dir') &&
      args.includes('--git-common-dir')
    ) {
      const commonDir = behavior.insideWorktree ? '/primary/.git' : '.git';
      return { stdout: `${behavior.repoRoot}\n.git\n${commonDir}\n`, stderr: '' };
    }
    if (args.includes('--show-toplevel')) return { stdout: `${behavior.repoRoot}\n`, stderr: '' };
    if (args.includes('--git-dir')) return { stdout: '.git\n', stderr: '' };
    if (args.includes('--git-common-dir')) {
      return { stdout: behavior.insideWorktree ? '/primary/.git\n' : '.git\n', stderr: '' };
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  });
}

beforeEach(() => {
  deleteRefMock.mockReset().mockResolvedValue(undefined);
  listRefsMock.mockReset().mockResolvedValue([]);
  gitExecMock.mockReset();
  repoByCwd.clear();
  defaultRepoBehavior = { repoRoot: '/repo' };
  installGitExecImpl();
  selectQueue.length = 0;
  getDbClientError = null;
});

describe('reconcileSavepointRefsForDeletedSessions', () => {
  it('removes only refs provably deleted in this DB; missing rows are kept', async () => {
    selectQueue.push([
      { id: 's-active', status: 'active', workingDir: '/work/dir' },
    ]);
    repoByCwd.set('/work/dir', { repoRoot: '/repo/root' });
    listRefsMock.mockResolvedValue([
      { sessionId: 's-active', sha: 'a'.repeat(40) },
      { sessionId: 's-archived', sha: 'b'.repeat(40) },
      { sessionId: 's-deleted', sha: 'c'.repeat(40) },
      { sessionId: 's-foreign', sha: 'd'.repeat(40) },
    ]);
    selectQueue.push([
      { id: 's-active', status: 'active' },
      { id: 's-archived', status: 'archived' },
      { id: 's-deleted', status: 'deleted' },
    ]);

    await reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true });

    expect(listRefsMock).toHaveBeenCalledWith('/repo/root', { timeoutMs: 5_000 });
    expect(deleteRefMock).toHaveBeenCalledTimes(1);
    expect(deleteRefMock).toHaveBeenCalledWith('/repo/root', 's-deleted', { timeoutMs: 5_000 });
  });

  it('skips entirely when the session query fails', async () => {
    selectQueue.push(new Error('db exploded'));

    await expect(reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true })).resolves.toBeUndefined();

    expect(gitExecMock).not.toHaveBeenCalled();
    expect(listRefsMock).not.toHaveBeenCalled();
    expect(deleteRefMock).not.toHaveBeenCalled();
  });

  it('avoids the macOS Apple Git install prompt for every startup probe', async () => {
    selectQueue.push([{ id: 's1', status: 'deleted', workingDir: '/work/dir' }]);
    repoByCwd.set('/work/dir', { repoRoot: '/repo/root' });

    await reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true });

    expect(gitExecMock).toHaveBeenCalled();
    for (const call of gitExecMock.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ avoidMacGitInstallPrompt: true }));
    }
  });

  it('skips non-git workdirs and dedupes repeated repo roots', async () => {
    selectQueue.push([
      { id: 's1', status: 'deleted', workingDir: '/repo/sub-a' },
      { id: 's2', status: 'deleted', workingDir: '/repo/sub-b' },
      { id: 's3', status: 'deleted', workingDir: '/plain/dir' },
    ]);
    repoByCwd.set('/repo/sub-a', { repoRoot: '/repo' });
    repoByCwd.set('/repo/sub-b', { repoRoot: '/repo' });
    repoByCwd.set('/plain/dir', 'non-git');
    listRefsMock.mockResolvedValue([{ sessionId: 's1', sha: 'a'.repeat(40) }]);
    selectQueue.push([{ id: 's1', status: 'deleted' }]);

    await reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true });

    expect(listRefsMock).toHaveBeenCalledTimes(1);
    expect(listRefsMock).toHaveBeenCalledWith('/repo', { timeoutMs: 5_000 });
    expect(deleteRefMock).toHaveBeenCalledTimes(1);
    expect(deleteRefMock).toHaveBeenCalledWith('/repo', 's1', { timeoutMs: 5_000 });
  });

  it('skips workdirs inside a managed worktree', async () => {
    selectQueue.push([{ id: 's1', status: 'deleted', workingDir: '/work/dir' }]);
    repoByCwd.set('/work/dir', { repoRoot: '/repo/root', insideWorktree: true });

    await reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true });

    expect(listRefsMock).not.toHaveBeenCalled();
    expect(deleteRefMock).not.toHaveBeenCalled();
  });

  it('continues with the next workdir when one repo fails', async () => {
    selectQueue.push([
      { id: 's1', status: 'deleted', workingDir: '/broken/dir' },
      { id: 's2', status: 'deleted', workingDir: '/ok/dir' },
    ]);
    repoByCwd.set('/broken/dir', new Error('detect failed'));
    repoByCwd.set('/ok/dir', { repoRoot: '/ok/repo' });
    listRefsMock.mockResolvedValue([{ sessionId: 's2', sha: 'a'.repeat(40) }]);
    selectQueue.push([{ id: 's2', status: 'deleted' }]);

    await expect(reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true })).resolves.toBeUndefined();

    expect(deleteRefMock).toHaveBeenCalledTimes(1);
    expect(deleteRefMock).toHaveBeenCalledWith('/ok/repo', 's2', { timeoutMs: 5_000 });
  });

  it('stops a stalled background scan without treating unknown directories as deleted', async () => {
    selectQueue.push(Array.from({ length: 20 }, (_, i) => ({ id: String(i), workingDir: '/dir-' + i })));
    const timeout = new GitExecError({ args: ['rev-parse'], exitCode: null, timedOut: true, stderr: '', stdout: '' });
    gitExecMock.mockRejectedValue(timeout);
    await reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true });
    expect(gitExecMock).toHaveBeenCalledTimes(3);
    expect(listRefsMock).not.toHaveBeenCalled();
    expect(deleteRefMock).not.toHaveBeenCalled();
  });

  it('does not query owners when a repo has no savepoint refs', async () => {
    selectQueue.push([{ id: 's1', status: 'active', workingDir: '/work/dir' }]);
    listRefsMock.mockResolvedValue([]);

    await reconcileSavepointRefsForDeletedSessions({ isDirectory: async () => true });

    expect(deleteRefMock).not.toHaveBeenCalled();
    expect(selectQueue).toHaveLength(0);
  });

  it('skips missing directories and regular files without spawning git, and probes existing dirs in one rev-parse call', async () => {
    const existingRepo = makeExistingDir('existing-repo');
    const deletedDir = path.join(tempRoot, `deleted-wt-${++tempSeq}`);
    const filePath = path.join(tempRoot, `plain-file-${++tempSeq}.txt`);
    fs.writeFileSync(filePath, 'not a dir');

    selectQueue.push([
      { id: 's-missing-1', status: 'deleted', workingDir: deletedDir },
      { id: 's-file', status: 'deleted', workingDir: filePath },
      { id: 's-live', status: 'deleted', workingDir: existingRepo },
    ]);
    repoByCwd.set(existingRepo, { repoRoot: existingRepo });
    listRefsMock.mockResolvedValue([{ sessionId: 's-live', sha: 'a'.repeat(40) }]);
    selectQueue.push([{ id: 's-live', status: 'deleted' }]);

    await reconcileSavepointRefsForDeletedSessions();

    expect(gitExecMock.mock.calls.some(([, cwd]) => cwd === deletedDir || cwd === filePath)).toBe(false);
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(gitExecMock).toHaveBeenCalledWith(
      ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
      existingRepo,
      expect.objectContaining({ repairSafeDirectory: false }),
    );
    expect(deleteRefMock).toHaveBeenCalledWith(existingRepo, 's-live', { timeoutMs: 5_000 });
  });

  it('does not let 200+ deleted workdirs crowd out live repositories', async () => {
    const liveRepoA = makeExistingDir('live-after-missing-a');
    const deletedRows = Array.from({ length: 205 }, (_, i) => ({
      id: `s-del-${i}`,
      status: 'deleted',
      workingDir: path.join(tempRoot, `gone-wt-${++tempSeq}-${i}`),
    }));
    selectQueue.push([
      ...deletedRows,
      { id: 's-live-a', status: 'deleted', workingDir: liveRepoA },
    ]);
    repoByCwd.set(liveRepoA, { repoRoot: liveRepoA });
    listRefsMock.mockResolvedValue([{ sessionId: 's-live-a', sha: 'b'.repeat(40) }]);
    selectQueue.push([{ id: 's-live-a', status: 'deleted' }]);

    await reconcileSavepointRefsForDeletedSessions();

    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(deleteRefMock).toHaveBeenCalledWith(liveRepoA, 's-live-a', { timeoutMs: 5_000 });
  });

  it.each(['usable', 'missing', 'relative PATH'] as const)('isolates cwd ENOENT when Git is %s', async (gitAvailability) => {
    const failedRepoA = makeExistingDir('failed-cwd-a');
    const failedRepoB = makeExistingDir('failed-cwd-b');
    const liveRepo = makeExistingDir('live-after-failed-cwd');
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
    const spawnErr = new GitExecError({ args: ['rev-parse'], exitCode: null, stdout: '', stderr: '', cause: enoent });
    repoByCwd.set(failedRepoA, spawnErr);
    repoByCwd.set(failedRepoB, spawnErr);
    repoByCwd.set(liveRepo, { repoRoot: liveRepo });
    const repoExec = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation(async (args: readonly string[], cwd?: string, opts?: unknown) => {
      if (args[0] !== '--version') return repoExec(args, cwd, opts);
      if (gitAvailability === 'missing') throw spawnErr;
      return { stdout: 'git version 2.51.0\n', stderr: '' };
    });
    listRefsMock.mockResolvedValue([{ sessionId: 's-live', sha: 'b'.repeat(40) }]);
    selectQueue.push([
      { id: 's-a', status: 'deleted', workingDir: failedRepoA },
      { id: 's-b', status: 'deleted', workingDir: failedRepoB },
      { id: 's-live', status: 'deleted', workingDir: liveRepo },
    ], [{ id: 's-live', status: 'deleted' }]);

    const originalPath = process.env.PATH;
    try {
      process.env.PATH = gitAvailability === 'relative PATH' ? './bin' : path.dirname(tempRoot);
      await reconcileSavepointRefsForDeletedSessions();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    const canConfirmMissing = process.platform !== 'win32' && gitAvailability !== 'relative PATH';
    if (canConfirmMissing && gitAvailability === 'missing') {
      expect(deleteRefMock).not.toHaveBeenCalled();
      expect(gitExecMock.mock.calls.map(([, cwd]) => cwd)).toEqual([failedRepoA, undefined]);
    } else {
      expect(deleteRefMock).toHaveBeenCalledExactlyOnceWith(liveRepo, 's-live', { timeoutMs: 5_000 });
      expect(gitExecMock.mock.calls.map(([, cwd]) => cwd)).toEqual(
        canConfirmMissing ? [failedRepoA, undefined, failedRepoB, liveRepo] : [failedRepoA, failedRepoB, liveRepo],
      );
    }
  });

  it.skipIf(process.platform === 'win32')('preserves trailing CR in POSIX paths when parsing combined rev-parse output', async () => {
    const crRepo = makeExistingDir('repo-with-cr\r');
    selectQueue.push([{ id: 's-cr', status: 'deleted', workingDir: crRepo }]);
    repoByCwd.set(crRepo, { repoRoot: crRepo });
    listRefsMock.mockResolvedValue([{ sessionId: 's-cr', sha: 'c'.repeat(40) }]);
    selectQueue.push([{ id: 's-cr', status: 'deleted' }]);

    await reconcileSavepointRefsForDeletedSessions();

    expect(listRefsMock).toHaveBeenCalledWith(crRepo, { timeoutMs: 5_000 });
    expect(deleteRefMock).toHaveBeenCalledWith(crRepo, 's-cr', { timeoutMs: 5_000 });
  });

  it('passes shutdown signal, 5s timeout, and 200ms abort kill grace to listSavepointRefs and deleteSavepointRef', async () => {
    selectQueue.push([{ id: 's-1', status: 'deleted', workingDir: '/work/dir' }]);
    repoByCwd.set('/work/dir', { repoRoot: '/repo/root' });
    listRefsMock.mockResolvedValue([
      { sessionId: 's-1', sha: 'a'.repeat(40) },
      { sessionId: 's-2', sha: 'b'.repeat(40) },
    ]);
    selectQueue.push([
      { id: 's-1', status: 'deleted' },
      { id: 's-2', status: 'deleted' },
    ]);

    const controller = new AbortController();
    deleteRefMock.mockImplementationOnce(async (_repo: string, _id: string, opts?: { signal?: AbortSignal }) => {
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) {
          resolve();
          return;
        }
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    });

    const reconciling = reconcileSavepointRefsForDeletedSessions({
      isDirectory: async () => true,
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(deleteRefMock).toHaveBeenCalledTimes(1);
    });
    controller.abort();
    await reconciling;

    const expectedOpts = {
      signal: controller.signal,
      timeoutMs: 5_000,
      abortKillGraceMs: 200,
    };
    expect(listRefsMock).toHaveBeenCalledWith('/repo/root', expectedOpts);
    expect(deleteRefMock).toHaveBeenCalledTimes(1);
    expect(deleteRefMock).toHaveBeenCalledWith('/repo/root', 's-1', expectedOpts);
  });
});
