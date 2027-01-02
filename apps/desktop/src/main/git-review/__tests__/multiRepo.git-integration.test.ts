import { promises as fs, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

type IpcHandler = (event: { sender: object }, payload: unknown) => unknown;
const ipc = vi.hoisted(() => {
  const handlers = new Map<string, IpcHandler>();
  return {
    handlers,
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        handlers.set(channel, handler);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
  };
});

const sessionRows = vi.hoisted(
  () =>
    new Map<
      string,
      { id: string; workingDir: string | null; worktreePath: string | null; remoteHostId: string | null }
    >(),
);

const sessionAutoDirs = vi.hoisted(() => new Map<string, string>());

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent-cindy-test-profile', isPackaged: true, getVersion: () => '0.0.0' },
  ipcMain: ipc.ipcMain,
  shell: { openPath: vi.fn(async () => '') },
  BrowserWindow: { fromWebContents: vi.fn() },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {},
}));

vi.mock('../scopeResolver.js', async () => {
  const core = await vi.importActual<typeof import('../scopeResolverCore.js')>('../scopeResolverCore.js');
  const { runGit } = await vi.importActual<typeof import('../gitRunner.js')>('../gitRunner.js');
  const defaultScopeResolverDeps = () => ({
    getSessionRow: async (sessionId: string) =>
      core.readSessionReviewRowSnapshot(sessionId) ?? sessionRows.get(sessionId) ?? null,
    getManagedWorktreePath: () => null,
    resolveSessionDir: async (input: { sessionId: string; fallbackWorkingDir: string | null }) => {
      const autoDir = sessionAutoDirs.get(input.sessionId);
      if (autoDir) {
        return {
          workdir: autoDir,
          head: null,
          source: 'telemetry' as const,
        };
      }
      return {
        workdir: input.fallbackWorkingDir,
        head: null,
        source: 'workingDir' as const,
      };
    },
    git: runGit,
  });
  return {
    ...core,
    defaultScopeResolverDeps,
    resolveReviewScope: (
      sessionId: string,
      deps = defaultScopeResolverDeps(),
      supportedVcs: 'git' | 'git-and-svn' = 'git',
    ) => core.resolveReviewScope(sessionId, deps, supportedVcs),
  };
});

vi.mock('../sshReviewBackend.js', async () => {
  const core = await vi.importActual<typeof import('../scopeResolverCore.js')>('../scopeResolverCore.js');
  return {
    createSshPreviewReaderDeps: () => {
      throw new Error('SSH preview not expected in local test');
    },
    withSessionReviewExecution: async <T,>(sessionId: string, task: () => Promise<T>): Promise<T> => {
      const row = sessionRows.get(sessionId);
      return row ? core.withSessionReviewRowSnapshot(row, task) : task();
    },
  };
});

import { isDeviceLinkInvoke, runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { enqueueGitRepoWrite } from '../../git-snapshot/gitRepoWriteQueue';
import { __gitReviewDeviceOpTesting } from '../device-op';
import { GitRunError, runGit } from '../gitRunner';
import { runHostClientOpenFile } from '../hostClientOpenFile';
import { GIT_REVIEW_INVOKE, registerGitReviewIpc } from '../ipc';
import {
  discoverReviewReposInDir,
  isSafeReviewRepoPath,
  listReviewRepos,
  parseOptionalRepoPath,
  resolveValidatedReviewRepoRoot,
  type MultiRepoDeps,
} from '../multiRepoCore';
import type { ScopeResolverDeps, SessionReviewRow } from '../scopeResolverCore';
import type {
  ReviewBranchDiffData,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewCommitResult,
  ReviewData,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewImagePreviewData,
  ReviewMarkdownPreviewData,
  ReviewPushResult,
  ReviewReposResult,
  ReviewStageOperationResult,
} from '../types';

const canSymlink = (() => {
  const probe = path.join(os.tmpdir(), `cindy-symlink-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    symlinkSync(`${probe}-target`, probe, 'file');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
})();

const ISOLATED_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpath(dir);
}

async function gitIn(cwd: string, args: readonly string[]): Promise<string> {
  const result = await runGit(args, { cwd, extraEnv: ISOLATED_GIT_ENV });
  return result.stdout.trim();
}

async function initTempRepo(
  dir: string,
  options: { branch?: string; files?: Record<string, string | Buffer>; withBareRemote?: string } = {},
): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const branch = options.branch ?? 'main';
  await gitIn(dir, ['init', '-b', branch]);
  await gitIn(dir, ['config', 'user.email', 'test@example.invalid']);
  await gitIn(dir, ['config', 'user.name', 'Test User']);
  await gitIn(dir, ['config', 'commit.gpgsign', 'false']);
  await gitIn(dir, ['config', 'core.hooksPath', '/dev/null']);
  await gitIn(dir, ['config', 'core.autocrlf', 'false']);
  const files = options.files ?? { 'README.md': '# initial\n' };
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  await gitIn(dir, ['add', '-A']);
  await gitIn(dir, ['commit', '--no-gpg-sign', '-m', 'initial commit']);
  if (options.withBareRemote) {
    await fs.mkdir(options.withBareRemote, { recursive: true });
    await gitIn(options.withBareRemote, ['init', '--bare', '-b', branch]);
    await gitIn(dir, ['remote', 'add', 'origin', options.withBareRemote]);
    await gitIn(dir, ['push', '-u', 'origin', branch]);
  }
  return fs.realpath(dir);
}

function makeDeps(
  row: SessionReviewRow | null,
  overrides: Partial<MultiRepoDeps> = {},
): MultiRepoDeps {
  return {
    getSessionRow: async () => row,
    getManagedWorktreePath: () => null,
    resolveSessionDir: async (input) => ({
      workdir: input.fallbackWorkingDir,
      head: null,
      source: 'workingDir',
    }),
    git: (args, opts) => runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } }),
    isDeviceLink: isDeviceLinkInvoke,
    ...overrides,
  };
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const chmodRestore: Array<{ target: string; mode: number }> = [];

afterEach(async () => {
  for (const entry of chmodRestore.splice(0)) {
    await fs.chmod(entry.target, entry.mode).catch(() => {});
  }
  sessionRows.clear();
  sessionAutoDirs.clear();
  ipc.handlers.clear();
});

afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('multiRepoCore discovery', () => {
  it('handles 0, 1, and 2+ repositories with depth limit and skips nested repos', async () => {
    const emptyRoot = await makeTempDir('cindy-mr-empty-');
    const emptyRes = await listReviewRepos(
      's-empty',
      makeDeps({ id: 's-empty', workingDir: emptyRoot, worktreePath: null, remoteHostId: null }),
    );
    expect(emptyRes).toEqual({
      eligible: true,
      repos: [],
      defaultRepoPath: null,
      activeAutoRepo: null,
      truncated: false,
      truncatedReason: null,
    });

    const singleRoot = await makeTempDir('cindy-mr-single-');
    await initTempRepo(path.join(singleRoot, 'app'), { branch: 'dev' });
    const singleRes = await listReviewRepos(
      's-single',
      makeDeps({ id: 's-single', workingDir: singleRoot, worktreePath: null, remoteHostId: null }),
    );
    expect(singleRes.eligible).toBe(true);
    expect(singleRes.repos).toEqual([
      { relativePath: 'app', branch: 'dev', isDetached: false, changedFiles: 0 },
    ]);
    expect(singleRes.defaultRepoPath).toBe('app');

    const multiRoot = await makeTempDir('cindy-mr-multi-');
    await initTempRepo(path.join(multiRoot, 'frontend'), { branch: 'feat-ui' });
    await initTempRepo(path.join(multiRoot, 'frontend', 'nested-sub'), { branch: 'nested' });
    await initTempRepo(path.join(multiRoot, 'services', 'backend'), { branch: 'main' });
    await initTempRepo(path.join(multiRoot, 'level1', 'level2', 'too-deep'), { branch: 'deep' });

    const multiRes = await listReviewRepos(
      's-multi',
      makeDeps({ id: 's-multi', workingDir: multiRoot, worktreePath: null, remoteHostId: null }),
    );
    expect(multiRes.eligible).toBe(true);
    expect(multiRes.repos.map((r) => r.relativePath)).toEqual(['frontend', 'services/backend']);
    expect(multiRes.defaultRepoPath).toBe('frontend');
    expect(multiRes.truncated).toBe(false);
  });

  it('skips ignored, hidden, sensitive, symlinked, and unreadable directories', async () => {
    const root = await makeTempDir('cindy-mr-skip-');
    const externalRepo = await makeTempDir('cindy-mr-ext-');
    await initTempRepo(externalRepo);
    await initTempRepo(path.join(root, 'valid-repo'));
    await initTempRepo(path.join(root, 'node_modules', 'pkg'));
    await initTempRepo(path.join(root, 'dist', 'out'));
    await initTempRepo(path.join(root, 'build', 'out'));
    await initTempRepo(path.join(root, 'vendor', 'lib'));
    await initTempRepo(path.join(root, '.venv', 'env'));
    await initTempRepo(path.join(root, '.hidden-repo'));
    await initTempRepo(path.join(root, 'apps', 'claude-code-bin'));

    if (canSymlink) {
      await fs.symlink(externalRepo, path.join(root, 'linked-outside'), 'dir');
      await fs.symlink(path.join(root, 'valid-repo'), path.join(root, 'linked-inside'), 'dir');
      const fakeDotGitLinkDir = path.join(root, 'symlink-dotgit');
      await fs.mkdir(fakeDotGitLinkDir, { recursive: true });
      await fs.symlink(path.join(externalRepo, '.git'), path.join(fakeDotGitLinkDir, '.git'), 'dir');
    }

    const unreadableDir = path.join(root, 'unreadable');
    await fs.mkdir(unreadableDir, { recursive: true });
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await fs.chmod(unreadableDir, 0o000);
      chmodRestore.push({ target: unreadableDir, mode: 0o755 });
    }

    const res = await listReviewRepos(
      's-skip',
      makeDeps({ id: 's-skip', workingDir: root, worktreePath: null, remoteHostId: null }),
    );
    expect(res.eligible).toBe(true);
    expect(res.repos.map((r) => r.relativePath)).toEqual(['valid-repo']);
  });

  it('enforces repo count limit, visited directory limit, and timeout budget', async () => {
    const root = await makeTempDir('cindy-mr-limits-');
    await initTempRepo(path.join(root, 'repo-a'));
    await initTempRepo(path.join(root, 'repo-b'));
    await initTempRepo(path.join(root, 'repo-c'));
    await fs.mkdir(path.join(root, 'dir-1'), { recursive: true });
    await fs.mkdir(path.join(root, 'dir-2'), { recursive: true });

    const repoCap = await discoverReviewReposInDir(root, {
      git: (args, opts) => runGit(args, { ...opts, extraEnv: ISOLATED_GIT_ENV }),
      maxRepos: 2,
    });
    expect(repoCap.repos).toHaveLength(2);
    expect(repoCap.truncated).toBe(true);
    expect(repoCap.truncatedReason).toBe('repo-limit');

    const dirCap = await discoverReviewReposInDir(root, {
      git: (args, opts) => runGit(args, { ...opts, extraEnv: ISOLATED_GIT_ENV }),
      maxVisitedDirs: 1,
    });
    expect(dirCap.truncated).toBe(true);
    expect(dirCap.truncatedReason).toBe('dir-limit');

    let ticks = 0;
    const timeoutCap = await discoverReviewReposInDir(root, {
      git: (args, opts) => runGit(args, { ...opts, extraEnv: ISOLATED_GIT_ENV }),
      maxDurationMs: 100,
      now: () => {
        ticks += 1;
        return ticks <= 2 ? 0 : 500;
      },
    });
    expect(timeoutCap.truncated).toBe(true);
    expect(timeoutCap.truncatedReason).toBe('timeout');
  });

  it('picks default repo by auto-resolved telemetry, then first dirty, then alphabetical', async () => {
    const root = await makeTempDir('cindy-mr-default-');
    const alpha = await initTempRepo(path.join(root, 'alpha'));
    const beta = await initTempRepo(path.join(root, 'beta'));
    const gamma = await initTempRepo(path.join(root, 'gamma'));
    const row: SessionReviewRow = { id: 's-def', workingDir: root, worktreePath: null, remoteHostId: null };

    const cleanRes = await listReviewRepos('s-def', makeDeps(row));
    expect(cleanRes.defaultRepoPath).toBe('alpha');

    await fs.writeFile(path.join(beta, 'README.md'), 'modified beta\n');
    const dirtyRes = await listReviewRepos('s-def', makeDeps(row));
    expect(dirtyRes.defaultRepoPath).toBe('beta');
    expect(dirtyRes.repos.find((r) => r.relativePath === 'beta')?.changedFiles).toBe(1);

    const telemetryRes = await listReviewRepos(
      's-def',
      makeDeps(row, {
        resolveSessionDir: async () => ({
          workdir: gamma,
          head: { kind: 'branch', branch: 'main', shortSha: null },
          source: 'telemetry',
        }),
      }),
    );
    expect(telemetryRes.defaultRepoPath).toBe('gamma');
    expect(alpha).toBeTruthy();
  });

  it('does not scan when workingDir is itself a git repo, svn working copy, ssh, worktree, or remote device', async () => {
    const gitRoot = await makeTempDir('cindy-mr-gitroot-');
    await initTempRepo(gitRoot);
    await initTempRepo(path.join(gitRoot, 'child-repo'));
    const readdirSpy = vi.spyOn(fs, 'readdir');
    const gitRes = await listReviewRepos(
      's-git',
      makeDeps({ id: 's-git', workingDir: gitRoot, worktreePath: null, remoteHostId: null }),
    );
    expect(gitRes.eligible).toBe(false);
    expect(gitRes.repos).toEqual([]);
    expect(readdirSpy).not.toHaveBeenCalled();
    readdirSpy.mockRestore();

    const svnRoot = await makeTempDir('cindy-mr-svn-');
    await fs.mkdir(path.join(svnRoot, '.svn'), { recursive: true });
    await fs.writeFile(path.join(svnRoot, '.svn', 'wc.db'), '');
    await initTempRepo(path.join(svnRoot, 'child-repo'));
    const svnRes = await listReviewRepos(
      's-svn',
      makeDeps({ id: 's-svn', workingDir: svnRoot, worktreePath: null, remoteHostId: null }),
    );
    expect(svnRes.eligible).toBe(false);

    const multiRoot = await makeTempDir('cindy-mr-ineligible-');
    await initTempRepo(path.join(multiRoot, 'repo-1'));
    const sshRes = await listReviewRepos(
      's-ssh',
      makeDeps({ id: 's-ssh', workingDir: multiRoot, worktreePath: null, remoteHostId: 'host-1' }),
    );
    expect(sshRes.eligible).toBe(false);

    const wtRes = await listReviewRepos(
      's-wt',
      makeDeps({ id: 's-wt', workingDir: multiRoot, worktreePath: path.join(multiRoot, 'repo-1'), remoteHostId: null }),
    );
    expect(wtRes.eligible).toBe(false);

    const remoteDeviceRes = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: 'git-review:remote-op' },
      () =>
        listReviewRepos(
          's-dev',
          makeDeps({ id: 's-dev', workingDir: multiRoot, worktreePath: null, remoteHostId: null }),
        ),
    );
    expect(remoteDeviceRes.eligible).toBe(false);
  });
});

describe('multiRepoCore path validation', () => {
  it('rejects absolute paths, traversal, symlinks, non-repos, and subdirectories inside a repo', async () => {
    const root = await makeTempDir('cindy-mr-validate-');
    const outside = await makeTempDir('cindy-mr-outside-');
    const validRepo = await initTempRepo(path.join(root, 'frontend'));
    await initTempRepo(outside);
    await fs.mkdir(path.join(validRepo, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'plain-dir'), { recursive: true });
    await fs.mkdir(path.join(root, 'fake-repo', '.git'), { recursive: true });
    await initTempRepo(path.join(validRepo, 'nested-repo'));

    if (canSymlink) {
      await fs.symlink(outside, path.join(root, 'escape-link'), 'dir');
      await fs.symlink(validRepo, path.join(root, 'alias-link'), 'dir');
    }

    const row: SessionReviewRow = { id: 's-val', workingDir: root, worktreePath: null, remoteHostId: null };
    const deps = makeDeps(row);

    expect(await resolveValidatedReviewRepoRoot('s-val', 'frontend', deps)).toBe(validRepo);

    for (const bad of [
      '',
      '/tmp/repo',
      'C:/repo',
      'C:\\repo',
      '..',
      '../outside',
      'frontend/../plain-dir',
      '.',
      './frontend',
      'frontend\\src',
      '.hidden',
      'node_modules/pkg',
      'a/b/c',
    ]) {
      expect(isSafeReviewRepoPath(bad)).toBe(false);
      expect(() => parseOptionalRepoPath({ repoPath: bad })).toThrow(/\[INVALID_PARAMS\]/);
      await expect(resolveValidatedReviewRepoRoot('s-val', bad, deps)).rejects.toThrow(/\[INVALID_PARAMS\]/);
    }

    await expect(resolveValidatedReviewRepoRoot('s-val', 'plain-dir', deps)).rejects.toThrow(/\[PRECONDITION_FAILED\]/);
    await expect(resolveValidatedReviewRepoRoot('s-val', 'fake-repo', deps)).rejects.toThrow(/\[PRECONDITION_FAILED\]/);
    await expect(resolveValidatedReviewRepoRoot('s-val', 'frontend/src', deps)).rejects.toThrow(/\[PRECONDITION_FAILED\]/);
    await expect(resolveValidatedReviewRepoRoot('s-val', 'frontend/nested-repo', deps)).rejects.toThrow(/\[PRECONDITION_FAILED\]/);

    if (canSymlink) {
      await expect(resolveValidatedReviewRepoRoot('s-val', 'escape-link', deps)).rejects.toThrow(/\[INVALID_PARAMS\]/);
      await expect(resolveValidatedReviewRepoRoot('s-val', 'alias-link', deps)).rejects.toThrow(/\[INVALID_PARAMS\]/);
    }

    await expect(
      resolveValidatedReviewRepoRoot(
        's-ssh',
        'frontend',
        makeDeps({ id: 's-ssh', workingDir: root, worktreePath: null, remoteHostId: 'ssh-1' }),
      ),
    ).rejects.toThrow(/\[PRECONDITION_FAILED\]/);
  });
});

describe('multi-repo IPC read and write isolation', () => {
  const openPathCalls: string[] = [];

  beforeEach(() => {
    openPathCalls.length = 0;
    registerGitReviewIpc({
      openFilePath: async (filePath) => {
        openPathCalls.push(filePath);
        return '';
      },
      isSessionRunning: () => false,
    });
  });

  function invokeIpc<T>(channel: string, payload: unknown): Promise<T> {
    const handler = ipc.handlers.get(channel);
    if (!handler) throw new Error(`Missing handler for ${channel}`);
    return Promise.resolve().then(() => handler({ sender: {} }, payload)) as Promise<T>;
  }

  it('isolates every read and write IPC (stage, unstage, discard, commit, push, merge) strictly to the selected repo', async () => {
    const workspace = await makeTempDir('cindy-mr-ipc-');
    const alphaRemote = await makeTempDir('cindy-mr-remote-a-');
    const betaRemote = await makeTempDir('cindy-mr-remote-b-');
    const alphaDir = await initTempRepo(path.join(workspace, 'alpha'), {
      branch: 'alpha-branch',
      files: {
        'notes.md': '# alpha initial\nline 2\nline 3\n',
        'pixel.png': PNG_1X1,
      },
      withBareRemote: alphaRemote,
    });
    const betaDir = await initTempRepo(path.join(workspace, 'beta'), {
      branch: 'beta-branch',
      files: {
        'notes.md': '# beta initial\nline 2\nline 3\n',
        'pixel.png': PNG_1X1,
      },
      withBareRemote: betaRemote,
    });

    await gitIn(betaDir, ['checkout', '-b', 'feature-beta']);
    await fs.writeFile(path.join(betaDir, 'feature.txt'), 'committed on beta branch\n');
    await gitIn(betaDir, ['add', 'feature.txt']);
    await gitIn(betaDir, ['commit', '--no-gpg-sign', '-m', 'beta feature commit']);
    await gitIn(betaDir, ['push', '-u', 'origin', 'feature-beta']);
    const betaFeatureOid = await gitIn(betaDir, ['rev-parse', 'HEAD']);

    await fs.writeFile(path.join(alphaDir, 'notes.md'), '# alpha edited\nline 2\nline 3\n');
    await fs.writeFile(path.join(betaDir, 'notes.md'), '# beta edited\nline 2\nline 3\n');
    await fs.writeFile(path.join(betaDir, 'extra.txt'), 'beta extra\n');
    await fs.writeFile(path.join(alphaDir, 'alpha-only.txt'), 'alpha untracked\n');

    const sessionId = 'session-multi-ipc';
    sessionRows.set(sessionId, {
      id: sessionId,
      workingDir: workspace,
      worktreePath: null,
      remoteHostId: null,
    });

    const reposRes = await invokeIpc<ReviewReposResult>(GIT_REVIEW_INVOKE.REPOS, { sessionId });
    expect(reposRes.eligible).toBe(true);
    expect(reposRes.repos.map((r) => r.relativePath)).toEqual(['alpha', 'beta']);

    const betaData = await invokeIpc<ReviewData>(GIT_REVIEW_INVOKE.GET, { sessionId, repoPath: 'beta' });
    expect(betaData.scope.repoRoot).toBe(betaDir);
    expect(betaData.scope.branch).toBe('feature-beta');
    expect(betaData.diffs.unstaged.map((d) => d.path).sort()).toEqual(['extra.txt', 'notes.md']);

    const betaSummary = await invokeIpc<ReviewDirtySummary>(GIT_REVIEW_INVOKE.SUMMARY, {
      sessionId,
      repoPath: 'beta',
    });
    expect(betaSummary.totalFiles).toBe(2);

    const betaCommits = await invokeIpc<ReviewCommitListData>(GIT_REVIEW_INVOKE.COMMITS, {
      sessionId,
      baseRef: 'beta-branch',
      repoPath: 'beta',
    });
    expect(betaCommits.commits.map((c) => c.oid)).toContain(betaFeatureOid);

    const betaCommitDiff = await invokeIpc<ReviewCommitDiffData>(GIT_REVIEW_INVOKE.COMMIT_DIFF, {
      sessionId,
      oid: betaFeatureOid,
      repoPath: 'beta',
    });
    expect(betaCommitDiff.diffs.map((d) => d.path)).toEqual(['feature.txt']);

    const betaBranchDiff = await invokeIpc<ReviewBranchDiffData>(GIT_REVIEW_INVOKE.BRANCH_DIFF, {
      sessionId,
      baseRef: 'beta-branch',
      repoPath: 'beta',
    });
    expect(betaBranchDiff.diffs.map((d) => d.path)).toEqual(['feature.txt']);

    const betaFileDiff = await invokeIpc<ReviewFileDiffData>(GIT_REVIEW_INVOKE.FILE_DIFF, {
      sessionId,
      source: 'unstaged',
      path: 'notes.md',
      repoPath: 'beta',
    });
    expect(betaFileDiff.diff?.rawPatch).toContain('beta edited');

    const betaNotesDiff = betaData.diffs.unstaged.find((d) => d.path === 'notes.md')!;
    const mdPreview = await invokeIpc<ReviewMarkdownPreviewData>(GIT_REVIEW_INVOKE.MARKDOWN_PREVIEW, {
      sessionId,
      diff: betaNotesDiff,
      repoPath: 'beta',
    });
    expect(mdPreview.content).toContain('# beta edited');

    await fs.writeFile(path.join(betaDir, 'pixel.png'), Buffer.concat([PNG_1X1, Buffer.from([0])]));
    const betaWithImg = await invokeIpc<ReviewData>(GIT_REVIEW_INVOKE.GET, { sessionId, repoPath: 'beta' });
    const betaImgDiff = betaWithImg.diffs.unstaged.find((d) => d.path === 'pixel.png')!;
    const imgPreview = await invokeIpc<ReviewImagePreviewData>(GIT_REVIEW_INVOKE.IMAGE_PREVIEW, {
      sessionId,
      diff: betaImgDiff,
      repoPath: 'beta',
    });
    expect(imgPreview.new?.present).toBe(true);
    await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.DISCARD_FILE, {
      sessionId,
      targets: [{ path: 'pixel.png', oldPath: null, source: 'unstaged' }],
      repoPath: 'beta',
    });

    await invokeIpc<void>(GIT_REVIEW_INVOKE.OPEN_FILE, {
      sessionId,
      path: 'notes.md',
      repoPath: 'beta',
    });
    expect(openPathCalls).toEqual([path.join(betaDir, 'notes.md')]);

    const alphaHeadBefore = await gitIn(alphaDir, ['rev-parse', 'HEAD']);
    const alphaRemoteBefore = await gitIn(alphaRemote, ['rev-parse', 'refs/heads/alpha-branch']);

    const stagedOne = await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.STAGE_FILE, {
      sessionId,
      targets: [{ path: 'extra.txt', oldPath: null, source: 'unstaged' }],
      repoPath: 'beta',
    });
    expect(stagedOne.data.status?.stagedCount).toBe(1);
    expect(await gitIn(alphaDir, ['diff', '--cached', '--name-only'])).toBe('');

    const unstagedOne = await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.UNSTAGE_FILE, {
      sessionId,
      targets: [{ path: 'extra.txt', oldPath: null, source: 'staged' }],
      repoPath: 'beta',
    });
    expect(unstagedOne.data.status?.stagedCount).toBe(0);

    const stagedHunk = await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.STAGE_HUNK, {
      sessionId,
      diff: betaNotesDiff,
      hunkIndex: 0,
      repoPath: 'beta',
    });
    expect(stagedHunk.data.status?.stagedCount).toBe(1);
    const betaNotesStaged = stagedHunk.data.diffs.staged.find((d) => d.path === 'notes.md')!;
    const unstagedHunk = await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.UNSTAGE_HUNK, {
      sessionId,
      diff: betaNotesStaged,
      hunkIndex: 0,
      repoPath: 'beta',
    });
    expect(unstagedHunk.data.status?.stagedCount).toBe(0);

    const discardedHunk = await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.DISCARD_HUNK, {
      sessionId,
      diff: betaNotesDiff,
      hunkIndex: 0,
      repoPath: 'beta',
    });
    expect(discardedHunk.data.diffs.unstaged.map((d) => d.path)).toEqual(['extra.txt']);
    expect(await fs.readFile(path.join(alphaDir, 'notes.md'), 'utf8')).toContain('# alpha edited');

    await fs.writeFile(path.join(betaDir, 'notes.md'), '# beta second edit\nline 2\nline 3\n');
    const discardedAll = await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.DISCARD_ALL, {
      sessionId,
      targets: [
        { path: 'notes.md', oldPath: null, source: 'unstaged' },
        { path: 'extra.txt', oldPath: null, source: 'unstaged' },
      ],
      expectedRepoRoot: betaDir,
      repoPath: 'beta',
    });
    expect(discardedAll.data.summary.totalFiles).toBe(0);
    expect(await fs.readFile(path.join(alphaDir, 'notes.md'), 'utf8')).toContain('# alpha edited');
    expect(await fs.readFile(path.join(alphaDir, 'alpha-only.txt'), 'utf8')).toBe('alpha untracked\n');

    await fs.writeFile(path.join(betaDir, 'commit-me.txt'), 'beta commit payload\n');
    await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.STAGE_ALL, {
      sessionId,
      targets: [{ path: 'commit-me.txt', oldPath: null, source: 'unstaged' }],
      repoPath: 'beta',
    });
    await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.UNSTAGE_ALL, {
      sessionId,
      targets: [{ path: 'commit-me.txt', oldPath: null, source: 'staged' }],
      repoPath: 'beta',
    });
    await invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.STAGE_ALL, {
      sessionId,
      targets: [{ path: 'commit-me.txt', oldPath: null, source: 'unstaged' }],
      repoPath: 'beta',
    });

    const commitRes = await invokeIpc<ReviewCommitResult>(GIT_REVIEW_INVOKE.COMMIT, {
      sessionId,
      message: 'commit only in beta',
      includeUnstaged: false,
      repoPath: 'beta',
    });
    expect(commitRes.commitOid).toBe(await gitIn(betaDir, ['rev-parse', 'HEAD']));
    expect(await gitIn(alphaDir, ['rev-parse', 'HEAD'])).toBe(alphaHeadBefore);
    expect(await fs.readFile(path.join(alphaDir, 'notes.md'), 'utf8')).toContain('# alpha edited');

    const pushRes = await invokeIpc<ReviewPushResult>(GIT_REVIEW_INVOKE.PUSH, {
      sessionId,
      repoPath: 'beta',
    });
    expect(pushRes.kind).toBe('pushed');
    expect(await gitIn(betaRemote, ['rev-parse', 'refs/heads/feature-beta'])).toBe(commitRes.commitOid);
    expect(await gitIn(alphaRemote, ['rev-parse', 'refs/heads/alpha-branch'])).toBe(alphaRemoteBefore);

    const mergePreview = await invokeIpc<{ kind: string }>(GIT_REVIEW_INVOKE.PREVIEW_LOCAL_MERGE, {
      sessionId,
      target: 'beta-branch',
      repoPath: 'beta',
    });
    expect(mergePreview.kind).toBe('blocked');
    await expect(
      invokeIpc(GIT_REVIEW_INVOKE.LOCAL_MERGE, {
        sessionId,
        target: 'beta-branch',
        lease: 'x',
        repoPath: '../escape',
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);

    await expect(
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'remote-pc', channel: 'git-review:remote-op' },
        () => __gitReviewDeviceOpTesting.handleRemoteOp({ op: 'get', payload: { sessionId, repoPath: 'beta' } }),
      ),
    ).rejects.toThrow(/\[PRECONDITION_FAILED\]/);

    const resolvedInputs: Array<{ sessionId: string; path: string; repoPath?: string }> = [];
    const openedPaths: string[] = [];
    await expect(
      runHostClientOpenFile(
        { sessionId, path: 'notes.md', repoPath: 'beta' },
        {
          check: () => {},
          resolve: async (_entry, input) => {
            resolvedInputs.push(input);
            return { targetReal: path.join(betaDir, 'notes.md') };
          },
          isFile: async () => true,
          open: async target => {
            openedPaths.push(target);
            return '';
          },
        },
      ),
    ).resolves.toBeUndefined();
    expect(resolvedInputs).toEqual([{ sessionId, path: 'notes.md', repoPath: 'beta' }]);
    expect(openedPaths).toEqual([path.join(betaDir, 'notes.md')]);
  });

  it('follows auto-resolved worktree repo outside scan list in both multi-repo and single-subrepo folders', async () => {
    const root = await makeTempDir('cindy-mr-auto-wt-');
    const alpha = await initTempRepo(path.join(root, 'alpha'), { branch: 'main' });
    const beta = await initTempRepo(path.join(root, 'beta'), { branch: 'main' });
    const wtDir = path.join(alpha, '.cindy-worktrees', 'feat-wt');
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await gitIn(alpha, ['worktree', 'add', '-b', 'feat-wt', wtDir]);
    const wtReal = await fs.realpath(wtDir);
    await fs.writeFile(path.join(wtReal, 'README.md'), 'worktree edit\n');
    await fs.writeFile(path.join(beta, 'README.md'), 'dirty beta edit\n');

    const multiSession = 's-auto-wt-multi';
    const multiRow: SessionReviewRow = {
      id: multiSession,
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    };
    sessionRows.set(multiSession, multiRow);
    sessionAutoDirs.set(multiSession, wtReal);

    const multiRepos = await listReviewRepos(
      multiSession,
      makeDeps(multiRow, {
        resolveSessionDir: async () => ({
          workdir: wtReal,
          head: { kind: 'branch', branch: 'feat-wt', shortSha: null },
          source: 'telemetry',
        }),
      }),
    );
    expect(multiRepos.eligible).toBe(true);
    expect(multiRepos.repos.map((r) => r.relativePath)).toEqual(['alpha', 'beta']);
    expect(multiRepos.defaultRepoPath).toBeNull();
    expect(multiRepos.activeAutoRepo).toEqual({
      name: 'alpha/.cindy-worktrees/feat-wt',
      branch: 'feat-wt',
      isDetached: false,
      changedFiles: 1,
    });
    expect(isSafeReviewRepoPath('alpha/.cindy-worktrees/feat-wt')).toBe(false);

    registerGitReviewIpc();
    const autoData = await invokeIpc<ReviewData>(GIT_REVIEW_INVOKE.GET, { sessionId: multiSession });
    expect(await fs.realpath(autoData.scope.repoRoot!)).toBe(wtReal);
    expect(autoData.scope.branch).toBe('feat-wt');

    sessionAutoDirs.set(multiSession, beta);
    await expect(
      invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.DISCARD_FILE, {
        sessionId: multiSession,
        targets: [{ path: 'README.md', oldPath: null, source: 'unstaged' }],
        expectedRepoRoot: wtReal,
      }),
    ).rejects.toThrow(/\[STALE_DIFF\]/);
    expect(await fs.readFile(path.join(beta, 'README.md'), 'utf8')).toBe('dirty beta edit\n');
    expect(await fs.readFile(path.join(wtReal, 'README.md'), 'utf8')).toBe('worktree edit\n');

    const singleRoot = await makeTempDir('cindy-mr-auto-single-');
    const onlyAlpha = await initTempRepo(path.join(singleRoot, 'alpha'), { branch: 'main' });
    const onlyWtDir = path.join(onlyAlpha, '.cindy-worktrees', 'feat-only');
    await fs.mkdir(path.dirname(onlyWtDir), { recursive: true });
    await gitIn(onlyAlpha, ['worktree', 'add', '-b', 'feat-only', onlyWtDir]);
    const onlyWtReal = await fs.realpath(onlyWtDir);
    await fs.writeFile(path.join(onlyWtReal, 'README.md'), 'only worktree edit\n');

    const singleRow: SessionReviewRow = {
      id: 's-auto-wt-single',
      workingDir: singleRoot,
      worktreePath: null,
      remoteHostId: null,
    };
    const singleRepos = await listReviewRepos(
      's-auto-wt-single',
      makeDeps(singleRow, {
        resolveSessionDir: async () => ({
          workdir: onlyWtReal,
          head: { kind: 'branch', branch: 'feat-only', shortSha: null },
          source: 'telemetry',
        }),
      }),
    );
    expect(singleRepos.eligible).toBe(true);
    expect(singleRepos.repos.map((r) => r.relativePath)).toEqual(['alpha']);
    expect(singleRepos.defaultRepoPath).toBeNull();
    expect(singleRepos.activeAutoRepo).toEqual({
      name: 'alpha/.cindy-worktrees/feat-only',
      branch: 'feat-only',
      isDetached: false,
      changedFiles: 1,
    });
  });

  it('marks discovery as truncated when verifying a candidate repo times out', async () => {
    const root = await makeTempDir('cindy-mr-probe-timeout-');
    const alpha = await initTempRepo(path.join(root, 'alpha'));
    const beta = await initTempRepo(path.join(root, 'beta'));
    const row: SessionReviewRow = {
      id: 's-probe-timeout',
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    };

    const res = await listReviewRepos(
      's-probe-timeout',
      makeDeps(row, {
        git: async (args, opts) => {
          if (opts?.cwd && path.resolve(opts.cwd) === beta && args[0] === 'rev-parse') {
            throw new GitRunError({
              args,
              cwd: opts.cwd,
              exitCode: null,
              stdout: '',
              stderr: '',
              timeoutMs: 500,
              message: 'git rev-parse timed out after 500ms',
            });
          }
          return runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });
        },
      }),
    );
    expect(res.eligible).toBe(true);
    expect(res.repos.map((r) => r.relativePath)).toEqual(['alpha']);
    expect(res.truncated).toBe(true);
    expect(res.truncatedReason).toBe('timeout');
    expect(alpha).toBeTruthy();
  });

  it('rejects with INTERNAL instead of eligible:false when workingDir eligibility probe times out', async () => {
    const root = await makeTempDir('cindy-mr-root-timeout-');
    await initTempRepo(path.join(root, 'alpha'));
    await initTempRepo(path.join(root, 'beta'));
    const row: SessionReviewRow = {
      id: 's-root-timeout',
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    };
    const timeoutDeps = makeDeps(row, {
      git: async (args, opts) => {
        if (opts?.cwd && path.resolve(opts.cwd) === root && args[0] === 'rev-parse') {
          throw new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode: null,
            stdout: '',
            stderr: '',
            timeoutMs: 500,
            message: 'git rev-parse timed out after 500ms',
          });
        }
        return runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });
      },
    });

    await expect(listReviewRepos('s-root-timeout', timeoutDeps)).rejects.toThrow(/\[INTERNAL\]/);
    await expect(resolveValidatedReviewRepoRoot('s-root-timeout', 'alpha', timeoutDeps)).rejects.toThrow(/\[INTERNAL\]/);
  });

  it('rejects with INTERNAL instead of falling back to a child repo when auto-resolved repo probe times out or fails', async () => {
    const root = await makeTempDir('cindy-mr-auto-timeout-');
    const alpha = await initTempRepo(path.join(root, 'alpha'), { branch: 'main' });
    await initTempRepo(path.join(root, 'beta'), { branch: 'main' });
    const wtDir = path.join(alpha, '.cindy-worktrees', 'feat-auto-timeout');
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await gitIn(alpha, ['worktree', 'add', '-b', 'feat-auto-timeout', wtDir]);
    const wtReal = await fs.realpath(wtDir);
    await fs.writeFile(path.join(alpha, 'README.md'), 'dirty alpha\n');

    const row: SessionReviewRow = {
      id: 's-auto-timeout',
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    };

    const autoProbeTimeoutDeps = makeDeps(row, {
      resolveSessionDir: async () => ({
        workdir: wtReal,
        head: { kind: 'branch', branch: 'feat-auto-timeout', shortSha: null },
        source: 'telemetry',
      }),
      git: async (args, opts) => {
        if (opts?.cwd && path.resolve(opts.cwd) === wtReal && args[0] === 'rev-parse') {
          throw new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode: null,
            stdout: '',
            stderr: '',
            timeoutMs: 1000,
            message: 'git rev-parse timed out after 1000ms',
          });
        }
        return runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });
      },
    });
    await expect(listReviewRepos('s-auto-timeout', autoProbeTimeoutDeps)).rejects.toThrow(/\[INTERNAL\]/);

    const resolverErrorDeps = makeDeps(row, {
      resolveSessionDir: async () => {
        throw new Error('session dir probe timed out');
      },
    });
    await expect(listReviewRepos('s-auto-timeout', resolverErrorDeps)).rejects.toThrow(/\[INTERNAL\]/);

    const autoAuthTimeoutDeps = makeDeps(row, {
      resolveSessionDir: async () => ({
        workdir: wtReal,
        head: { kind: 'branch', branch: 'feat-auto-timeout', shortSha: null },
        source: 'telemetry',
      }),
      authorizeRepo: async (repoRootReal) => (repoRootReal === wtReal ? 'timed-out' : 'authorized'),
    });
    await expect(listReviewRepos('s-auto-timeout', autoAuthTimeoutDeps)).rejects.toThrow(/\[INTERNAL\]/);

    const autoAuthDeniedDeps = makeDeps(row, {
      resolveSessionDir: async () => ({
        workdir: wtReal,
        head: { kind: 'branch', branch: 'feat-auto-timeout', shortSha: null },
        source: 'telemetry',
      }),
      authorizeRepo: async (repoRootReal) => (repoRootReal === wtReal ? 'denied' : 'authorized'),
    });
    const deniedRes = await listReviewRepos('s-auto-timeout', autoAuthDeniedDeps);
    expect(deniedRes.activeAutoRepo).toBeNull();
    expect(deniedRes.repos.map((r) => r.relativePath)).toEqual(['alpha', 'beta']);
  });

  it('revalidates selected repo after write-queue wait and rejects swapped directory without mutating either repo', async () => {
    const root = await makeTempDir('cindy-mr-queue-swap-');
    const alphaDir = await initTempRepo(path.join(root, 'alpha'), { branch: 'main' });
    const betaDir = await initTempRepo(path.join(root, 'beta'), { branch: 'main' });
    const gammaDir = await initTempRepo(path.join(root, 'gamma'), { branch: 'main' });
    await fs.writeFile(path.join(alphaDir, 'README.md'), 'alpha edit\n');
    await fs.writeFile(path.join(betaDir, 'README.md'), 'beta edit\n');
    await fs.writeFile(path.join(gammaDir, 'README.md'), 'gamma edit\n');

    const sessionId = 's-queue-swap';
    sessionRows.set(sessionId, {
      id: sessionId,
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    });
    registerGitReviewIpc();

    const gate1 = Promise.withResolvers<void>();
    const entered1 = Promise.withResolvers<void>();
    const hold1 = enqueueGitRepoWrite(betaDir, async () => {
      entered1.resolve();
      await gate1.promise;
    });
    await entered1.promise;

    const queuedSwapWrite = invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.STAGE_ALL, {
      sessionId,
      targets: [{ path: 'README.md', oldPath: null, source: 'unstaged' }],
      repoPath: 'beta',
    });
    await new Promise((resolve) => setTimeout(resolve, 120));

    const betaBackup = path.join(root, 'beta-orig');
    await fs.rename(betaDir, betaBackup);
    await fs.rename(gammaDir, betaDir);
    gate1.resolve();
    await hold1;

    await expect(queuedSwapWrite).rejects.toThrow(/\[PRECONDITION_FAILED\]/);
    expect(await gitIn(betaBackup, ['diff', '--cached', '--name-only'])).toBe('');
    expect(await gitIn(betaDir, ['diff', '--cached', '--name-only'])).toBe('');

    const gate2 = Promise.withResolvers<void>();
    const entered2 = Promise.withResolvers<void>();
    const hold2 = enqueueGitRepoWrite(alphaDir, async () => {
      entered2.resolve();
      await gate2.promise;
    });
    await entered2.promise;

    const queuedNormalWrite = invokeIpc<ReviewStageOperationResult>(GIT_REVIEW_INVOKE.STAGE_ALL, {
      sessionId,
      targets: [{ path: 'README.md', oldPath: null, source: 'unstaged' }],
      repoPath: 'alpha',
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    gate2.resolve();
    await hold2;

    const normalRes = await queuedNormalWrite;
    expect(normalRes.operation.succeeded).toEqual(['README.md']);
    expect(await gitIn(alphaDir, ['diff', '--cached', '--name-only'])).toBe('README.md');
  });

  it('marks discovery incomplete without truncatedReason on non-ENOENT subdirectory readdir errors while treating ENOENT as complete', async () => {
    const root = await makeTempDir('cindy-mr-readdir-err-');
    const groupDir = path.join(root, 'group');
    await initTempRepo(path.join(groupDir, 'alpha'), { branch: 'main' });
    await initTempRepo(path.join(root, 'beta'), { branch: 'main' });
    const gitWithEnv = (args: readonly string[], opts?: Parameters<typeof runGit>[1]) =>
      runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });

    const originalReaddir = fs.readdir.bind(fs);
    const ioSpy = vi.spyOn(fs, 'readdir').mockImplementation(((dir: Parameters<typeof fs.readdir>[0], opts?: unknown) => {
      if (path.resolve(String(dir)) === groupDir) {
        const err = Object.assign(new Error('transient I/O error'), { code: 'EIO' });
        return Promise.reject(err);
      }
      return originalReaddir(dir, opts as Parameters<typeof fs.readdir>[1]);
    }) as typeof fs.readdir);
    try {
      const ioRes = await discoverReviewReposInDir(root, { git: gitWithEnv });
      expect(ioRes.repos.map((r) => r.relativePath)).toEqual(['beta']);
      expect(ioRes.truncated).toBe(true);
      expect(ioRes.truncatedReason).toBeNull();
    } finally {
      ioSpy.mockRestore();
    }

    const enoentSpy = vi.spyOn(fs, 'readdir').mockImplementation(((dir: Parameters<typeof fs.readdir>[0], opts?: unknown) => {
      if (path.resolve(String(dir)) === groupDir) {
        const err = Object.assign(new Error('no such directory'), { code: 'ENOENT' });
        return Promise.reject(err);
      }
      return originalReaddir(dir, opts as Parameters<typeof fs.readdir>[1]);
    }) as typeof fs.readdir);
    try {
      const enoentRes = await discoverReviewReposInDir(root, { git: gitWithEnv });
      expect(enoentRes.repos.map((r) => r.relativePath)).toEqual(['beta']);
      expect(enoentRes.truncated).toBe(false);
      expect(enoentRes.truncatedReason).toBeNull();
    } finally {
      enoentSpy.mockRestore();
    }
  });

  it('continues scanning nested grouping directories when a root sibling lstat .git fails with EACCES', async () => {
    const root = await makeTempDir('cindy-mr-root-eacces-');
    const lockedDir = path.join(root, 'a-locked');
    await fs.mkdir(lockedDir, { recursive: true });
    await initTempRepo(path.join(root, 'group', 'alpha'), { branch: 'main' });
    const lockedDotGit = path.join(lockedDir, '.git');
    const gitWithEnv = (args: readonly string[], opts?: Parameters<typeof runGit>[1]) =>
      runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });

    const originalLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((
      target: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (path.resolve(String(target)) === lockedDotGit) {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return Promise.reject(err);
      }
      return originalLstat(target, opts);
    }) as typeof fs.lstat);
    try {
      const res = await discoverReviewReposInDir(root, { git: gitWithEnv });
      expect(res.repos.map((r) => r.relativePath)).toEqual(['group/alpha']);
      expect(res.truncated).toBe(true);
      expect(res.truncatedReason).toBeNull();
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('continues scanning subsequent grouping directories when a depth-2 child or grouping directory fails to read', async () => {
    const root = await makeTempDir('cindy-mr-depth2-err-');
    const groupA = path.join(root, 'group-a');
    const lockedChild = path.join(groupA, 'a-locked');
    await fs.mkdir(lockedChild, { recursive: true });
    await initTempRepo(path.join(groupA, 'good'), { branch: 'main' });
    await initTempRepo(path.join(root, 'group-b', 'beta'), { branch: 'main' });
    await initTempRepo(path.join(root, 'group-c', 'gamma'), { branch: 'main' });
    const lockedChildDotGit = path.join(lockedChild, '.git');
    const gitWithEnv = (args: readonly string[], opts?: Parameters<typeof runGit>[1]) =>
      runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });

    const originalLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((
      target: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (path.resolve(String(target)) === lockedChildDotGit) {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return Promise.reject(err);
      }
      return originalLstat(target, opts);
    }) as typeof fs.lstat);
    try {
      const lstatRes = await discoverReviewReposInDir(root, { git: gitWithEnv });
      expect(lstatRes.repos.map((r) => r.relativePath)).toEqual([
        'group-a/good',
        'group-b/beta',
        'group-c/gamma',
      ]);
      expect(lstatRes.truncated).toBe(true);
      expect(lstatRes.truncatedReason).toBeNull();
    } finally {
      lstatSpy.mockRestore();
    }

    const originalReaddir = fs.readdir.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((
      dir: Parameters<typeof fs.readdir>[0],
      opts?: unknown,
    ) => {
      if (path.resolve(String(dir)) === groupA) {
        const err = Object.assign(new Error('transient I/O error'), { code: 'EIO' });
        return Promise.reject(err);
      }
      return originalReaddir(dir, opts as Parameters<typeof fs.readdir>[1]);
    }) as typeof fs.readdir);
    try {
      const readdirRes = await discoverReviewReposInDir(root, { git: gitWithEnv });
      expect(readdirRes.repos.map((r) => r.relativePath)).toEqual(['group-b/beta', 'group-c/gamma']);
      expect(readdirRes.truncated).toBe(true);
      expect(readdirRes.truncatedReason).toBeNull();
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('still reports dir-limit, repo-limit, and timeout reasons after a read error without losing verified repos', async () => {
    const root = await makeTempDir('cindy-mr-err-and-cap-');
    const lockedDir = path.join(root, 'a-locked');
    await fs.mkdir(lockedDir, { recursive: true });
    await initTempRepo(path.join(root, 'group-a', 'alpha'), { branch: 'main' });
    const betaDir = await initTempRepo(path.join(root, 'group-b', 'beta'), { branch: 'main' });
    await initTempRepo(path.join(root, 'group-c', 'gamma'), { branch: 'main' });
    const lockedDotGit = path.join(lockedDir, '.git');
    const gitWithEnv = (args: readonly string[], opts?: Parameters<typeof runGit>[1]) =>
      runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });

    const originalLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((
      target: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (path.resolve(String(target)) === lockedDotGit) {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return Promise.reject(err);
      }
      return originalLstat(target, opts);
    }) as typeof fs.lstat);
    try {
      const dirCap = await discoverReviewReposInDir(root, {
        git: gitWithEnv,
        maxVisitedDirs: 2,
      });
      expect(dirCap.repos.map((r) => r.relativePath)).toEqual(['group-a/alpha']);
      expect(dirCap.truncated).toBe(true);
      expect(dirCap.truncatedReason).toBe('dir-limit');

      const repoCap = await discoverReviewReposInDir(root, {
        git: gitWithEnv,
        maxRepos: 2,
      });
      expect(repoCap.repos.map((r) => r.relativePath)).toEqual(['group-a/alpha', 'group-b/beta']);
      expect(repoCap.truncated).toBe(true);
      expect(repoCap.truncatedReason).toBe('repo-limit');

      let ticks = 0;
      const bfsTimeout = await discoverReviewReposInDir(root, {
        git: gitWithEnv,
        maxDurationMs: 100,
        now: () => {
          ticks += 1;
          return ticks <= 4 ? 0 : 500;
        },
      });
      expect(bfsTimeout.truncated).toBe(true);
      expect(bfsTimeout.truncatedReason).toBe('timeout');

      const verifyTimeout = await discoverReviewReposInDir(root, {
        git: async (args, opts) => {
          if (opts?.cwd && path.resolve(opts.cwd) === betaDir && args[0] === 'rev-parse') {
            throw new GitRunError({
              args,
              cwd: opts.cwd,
              exitCode: null,
              stdout: '',
              stderr: '',
              timeoutMs: 500,
              message: 'git rev-parse timed out after 500ms',
            });
          }
          return gitWithEnv(args, opts);
        },
      });
      expect(verifyTimeout.repos.map((r) => r.relativePath)).toEqual([
        'group-a/alpha',
        'group-c/gamma',
      ]);
      expect(verifyTimeout.truncated).toBe(true);
      expect(verifyTimeout.truncatedReason).toBe('timeout');
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('marks discovery incomplete on verifyGitRepoRoot .git EACCES/EIO and throws INTERNAL on workingDir realpath EIO', async () => {
    const root = await makeTempDir('cindy-mr-verify-io-');
    const alpha = await initTempRepo(path.join(root, 'alpha'), { branch: 'main' });
    await initTempRepo(path.join(root, 'beta'), { branch: 'main' });
    const alphaDotGit = path.join(alpha, '.git');
    const gitWithEnv = (args: readonly string[], opts?: Parameters<typeof runGit>[1]) =>
      runGit(args, { ...opts, extraEnv: { ...ISOLATED_GIT_ENV, ...opts?.extraEnv } });

    for (const code of ['EACCES', 'EIO'] as const) {
      let alphaDotGitCalls = 0;
      const originalLstat = fs.lstat.bind(fs);
      const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((
        target: Parameters<typeof fs.lstat>[0],
        opts?: Parameters<typeof fs.lstat>[1],
      ) => {
        if (path.resolve(String(target)) === alphaDotGit) {
          alphaDotGitCalls += 1;
          if (alphaDotGitCalls === 2) {
            const err = Object.assign(new Error(`simulated ${code}`), { code });
            return Promise.reject(err);
          }
        }
        return originalLstat(target, opts);
      }) as typeof fs.lstat);
      try {
        const res = await discoverReviewReposInDir(root, { git: gitWithEnv });
        expect(res.repos.map((r) => r.relativePath)).toEqual(['beta']);
        expect(res.truncated).toBe(true);
        expect(res.truncatedReason).toBeNull();
      } finally {
        lstatSpy.mockRestore();
      }
    }

    const row: SessionReviewRow = {
      id: 's-wd-realpath-eio',
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    };
    const originalRealpath = fs.realpath.bind(fs);
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(((
      target: Parameters<typeof fs.realpath>[0],
      opts?: Parameters<typeof fs.realpath>[1],
    ) => {
      if (path.resolve(String(target)) === root) {
        const err = Object.assign(new Error('transient I/O error'), { code: 'EIO' });
        return Promise.reject(err);
      }
      return originalRealpath(target, opts);
    }) as typeof fs.realpath);
    try {
      await expect(listReviewRepos('s-wd-realpath-eio', makeDeps(row))).rejects.toThrow(
        /\[INTERNAL\]/,
      );
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it('filters out unselectable directory names such as C:odd and git~1 from repository discovery', async () => {
    const root = await makeTempDir('cindy-mr-unsafe-name-');
    await initTempRepo(path.join(root, 'alpha'), { branch: 'main' });
    await initTempRepo(path.join(root, 'git~1'), { branch: 'main' });
    if (process.platform !== 'win32') {
      await initTempRepo(path.join(root, 'C:odd'), { branch: 'main' });
    }
    const row: SessionReviewRow = {
      id: 's-unsafe-name',
      workingDir: root,
      worktreePath: null,
      remoteHostId: null,
    };

    const res = await listReviewRepos('s-unsafe-name', makeDeps(row));
    expect(res.eligible).toBe(true);
    expect(res.repos.map((r) => r.relativePath)).toEqual(['alpha']);
    expect(res.defaultRepoPath).toBe('alpha');
    expect(res.truncated).toBe(false);
    expect(res.truncatedReason).toBeNull();
  });
});
