import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { captureWorktreeContent, listSnapshotRefs } from '../contentSnapshot';
import {
  _resetRepositoryCheckWarningsForTest,
  _setWorktreeAutoCleanupPolicyStoreForTest,
  cleanupIdleWorktrees,
  configureWorktreeCleanupRuntimeGuard,
  invalidateWorktreeSizeCache,
  listWorktreeCleanupCandidates,
  runIdleWorktreeAutoCleanupIfEnabled,
} from '../idleWorktreeCleanup';
import { writeRecycleRecord, type WorktreeRecycleRecord } from '../recycleJournal';
import { verifyFailedRecycleResidual } from '../residualRecovery';
import { physicalWorktreeKey, worktreeResourceId } from '../resourceLock';
import * as worktreeStore from '../worktreeStore';
import { computeWorktreeStorageViewModel } from '../../../renderer/components/status/worktreeStorageModel';

const logMocks = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../logger', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger')>();
  return {
    ...original,
    createLogger: () => logMocks,
  };
});

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_NO_LAZY_FETCH: '1',
      LC_ALL: 'C',
      ...extraEnv,
    },
  });
}

function makeMemoryPolicyStore(initial?: Record<string, unknown>) {
  const data = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    get: (key: string, fallback?: unknown) => (data.has(key) ? data.get(key) : fallback),
    set: (key: string, value: unknown) => {
      data.set(key, value);
    },
  } as unknown as NonNullable<Parameters<typeof _setWorktreeAutoCleanupPolicyStoreForTest>[0]>;
}

async function createRepoWithWorktree(
  root: string,
  name: string,
  wtName: string,
  initialFiles: Record<string, string> = { 'README.md': 'base\n' },
): Promise<{ repo: string; wtPath: string; headCommit: string }> {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  git(repo, ['add', '--all']);
  git(repo, ['commit', '-m', 'init']);
  const headCommit = git(repo, ['rev-parse', 'HEAD']).trim();

  const wtPath = path.join(repo, '.cindy-worktrees', wtName);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repo, ['worktree', 'add', '-b', `cindy/${wtName}`, wtPath]);
  return { repo, wtPath, headCommit };
}

async function seedFailedRecycleResidual(params: {
  repo: string;
  wtPath: string;
  branch: string;
  sessionId: string;
  snapshotRef: string;
  removingSince?: number;
  removeGitLink?: boolean;
}): Promise<WorktreeRecycleRecord> {
  const snapshot = await captureWorktreeContent(params.wtPath, params.snapshotRef, {
    includeUntracked: true,
    captureConflictState: true,
  });
  const removingSince = params.removingSince ?? Date.now() - 60_000;
  const recordId = worktreeResourceId(await physicalWorktreeKey(params.wtPath));
  const record: WorktreeRecycleRecord = {
    version: 1,
    id: recordId,
    generation: 'gen-1',
    meta: {
      sessionId: params.sessionId,
      name: path.basename(params.wtPath),
      path: params.wtPath,
      branch: params.branch,
      sourceBranch: 'main',
      baseRepo: params.repo,
      createdAt: new Date(removingSince - 60_000).toISOString(),
    },
    requestedAt: new Date(removingSince).toISOString(),
    phase: 'removing',
    attempts: 1,
    nextAttemptAt: Date.now() + 60_000,
    reason: 'EBUSY: resource busy',
    snapshot,
    removingSince,
    removalDiscardable: [],
  };
  await writeRecycleRecord(record);
  if (params.removeGitLink !== false) {
    fs.rmSync(path.join(params.wtPath, '.git'), { force: true });
  }
  return record;
}

describe('worktree cleanup data-loss protection (real git)', () => {
  let root: string;
  let tempUserData: string;
  let tempAppData: string;

  const baseDeps = {
    readActiveSessionPaths: async () => [],
    readRunningSessionPaths: async () => [],
    readRuntimeLeasePaths: async () => new Set<string>(),
  };

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-cleanup-loss-')));
    tempUserData = path.join(root, 'user-data');
    tempAppData = path.join(root, 'app-data');
    fs.mkdirSync(tempUserData, { recursive: true });
    fs.mkdirSync(tempAppData, { recursive: true });
    configureUserDataDir(tempUserData);
    configureAppDataDir(tempAppData);
  });

  afterAll(() => {
    configureWorktreeCleanupRuntimeGuard((task) => task(() => false));
    fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _resetRepositoryCheckWarningsForTest();
    invalidateWorktreeSizeCache();
    _setWorktreeAutoCleanupPolicyStoreForTest(makeMemoryPolicyStore());
    worktreeStore._setStoreForTests({ get: () => ({}), set: () => {} });
    configureWorktreeCleanupRuntimeGuard((task) => task(() => true));
  });

  afterEach(() => {
    _setWorktreeAutoCleanupPolicyStoreForTest(null);
    worktreeStore._setStoreForTests(null);
  });

  it('keeps a residual with a new file out of reclaimable items and deletes it only on explicit force', async () => {
    const { repo, wtPath } = await createRepoWithWorktree(root, 'repo-residual-new-file', 'task-new');
    fs.writeFileSync(path.join(wtPath, 'tracked-before.txt'), 'old content\n');
    await seedFailedRecycleResidual({
      repo,
      wtPath,
      branch: 'cindy/task-new',
      sessionId: 'sess-new',
      snapshotRef: 'refs/cindy/worktree-recovery/earlier-new',
    });

    const newFile = path.join(wtPath, 'new-unsaved-notes.txt');
    fs.writeFileSync(newFile, 'CREATED_AFTER_FAILED_RECYCLE\n');

    const scan = await listWorktreeCleanupCandidates(repo, baseDeps);
    const candidate = scan.items.find((item) => item.path === wtPath)!;
    expect(candidate).toMatchObject({ failedRecycle: true, category: 'caution' });

    const vm = computeWorktreeStorageViewModel({
      response: scan,
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(vm.reclaimableItems.some((item) => item.candidate.path === wtPath)).toBe(false);
    expect(vm.inUseItems.find((item) => item.candidate.path === wtPath)?.canForceDelete).toBe(true);

    const nonForce = await cleanupIdleWorktrees({ baseRepo: repo, paths: [wtPath] }, baseDeps);
    expect(nonForce.removedCount).toBe(0);
    expect(nonForce.results[0]).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(fs.existsSync(newFile)).toBe(true);

    const forceRes = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [wtPath], force: true, allowUnpushed: true, deleteMergedBranches: false },
      baseDeps,
    );
    expect(forceRes.removedCount).toBe(1);
    expect(forceRes.results[0]).toMatchObject({ ok: true });
    expect(fs.existsSync(wtPath)).toBe(false);

    const directRefs = [...(await listSnapshotRefs(repo)).keys()].filter((ref) =>
      ref.startsWith('refs/cindy/worktree-recovery/direct-cleanup/'),
    );
    expect(directRefs).toHaveLength(0);
  });

  it('detects modified file content and unreadable files in a residual even when filename and mtime match the backup', async () => {
    const { repo, wtPath } = await createRepoWithWorktree(root, 'repo-residual-modified', 'task-mod');
    const notePath = path.join(wtPath, 'notes.txt');
    fs.writeFileSync(notePath, 'version-1\n');
    const removingSince = Date.now() + 60_000;
    await seedFailedRecycleResidual({
      repo,
      wtPath,
      branch: 'cindy/task-mod',
      sessionId: 'sess-mod',
      snapshotRef: 'refs/cindy/worktree-recovery/earlier-mod',
      removingSince,
    });

    const unreadableFs = {
      ...fsPromises,
      open: async (target: Parameters<typeof fsPromises.open>[0], ...rest: unknown[]) => {
        if (path.resolve(String(target)) === path.resolve(notePath)) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return (fsPromises.open as (...args: unknown[]) => ReturnType<typeof fsPromises.open>)(target, ...rest);
      },
    } as typeof fsPromises;
    expect((await verifyFailedRecycleResidual(wtPath, repo, undefined, unreadableFs)).covered).toBe(false);

    const older = new Date(removingSince - 120_000);
    fs.writeFileSync(notePath, 'version-2\n');
    fs.utimesSync(notePath, older, older);

    const check = await verifyFailedRecycleResidual(wtPath, repo);
    expect(check.covered).toBe(false);

    const scan = await listWorktreeCleanupCandidates(repo, baseDeps);
    expect(scan.items.find((item) => item.path === wtPath)?.category).toBe('caution');

    const nonForce = await cleanupIdleWorktrees({ baseRepo: repo, paths: [wtPath] }, baseDeps);
    expect(nonForce.removedCount).toBe(0);
    expect(nonForce.results[0]).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(fs.readFileSync(notePath, 'utf8')).toBe('version-2\n');
  });

  it.each<{ name: string; config: [string, string]; files: Record<string, string> }>([
    { name: 'core.autocrlf', config: ['core.autocrlf', 'true'], files: {} },
    { name: '.gitattributes', config: ['core.autocrlf', 'false'], files: { '.gitattributes': '*.txt text eol=crlf\n' } },
  ])('compares residual files the way Git saved them when $name converts line endings', async ({ name, config, files }) => {
    const slug = name.replace(/\W/g, '');
    const { repo, wtPath } = await createRepoWithWorktree(root, `repo-eol-${slug}`, `task-${slug}`, {
      'README.md': 'base\n',
      'notes.txt': 'line 1\nline 2\n',
      'docs/中文 notes.txt': 'more\n',
      ...files,
    });
    git(repo, ['config', config[0], config[1]]);
    fs.rmSync(path.join(wtPath, 'notes.txt'));
    fs.rmSync(path.join(wtPath, 'docs', '中文 notes.txt'));
    git(wtPath, ['checkout', '--', '.']);
    const notes = path.join(wtPath, 'notes.txt');
    expect(fs.readFileSync(notes, 'utf8')).toBe('line 1\r\nline 2\r\n');
    await seedFailedRecycleResidual({
      repo,
      wtPath,
      branch: `cindy/task-${slug}`,
      sessionId: `sess-${slug}`,
      snapshotRef: `refs/cindy/worktree-recovery/earlier-${slug}`,
      removingSince: Date.now() + 60_000,
    });
    fs.rmSync(path.join(wtPath, '.gitattributes'), { force: true });

    expect((await verifyFailedRecycleResidual(wtPath, repo)).covered).toBe(true);

    fs.writeFileSync(notes, 'line 1\r\nline 2 edited\r\n');
    expect((await verifyFailedRecycleResidual(wtPath, repo)).covered).toBe(false);
  });

  it('keeps a residual with a nested git repository out of reclaimable items and deletes it after force confirmation', async () => {
    const { repo, wtPath } = await createRepoWithWorktree(root, 'repo-nested-git', 'task-nested');
    const removingSince = Date.now() + 60_000;
    await seedFailedRecycleResidual({
      repo,
      wtPath,
      branch: 'cindy/task-nested',
      sessionId: 'sess-nested',
      snapshotRef: 'refs/cindy/worktree-recovery/earlier-nested',
      removingSince,
    });

    const subrepo = path.join(wtPath, 'subrepo');
    fs.mkdirSync(subrepo, { recursive: true });
    git(subrepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(subrepo, 'committed.txt'), 'SUB_COMMITTED\n');
    git(subrepo, ['add', 'committed.txt']);
    git(subrepo, ['commit', '-m', 'sub init']);
    fs.writeFileSync(path.join(subrepo, 'uncommitted.txt'), 'NESTED_UNCOMMITTED_SECRET\n');

    expect((await verifyFailedRecycleResidual(wtPath, repo)).covered).toBe(false);

    const scan = await listWorktreeCleanupCandidates(repo, baseDeps);
    expect(scan.items.find((item) => item.path === wtPath)).toMatchObject({
      failedRecycle: true,
      category: 'caution',
    });

    const vm = computeWorktreeStorageViewModel({
      response: scan,
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(vm.reclaimableItems.some((item) => item.candidate.path === wtPath)).toBe(false);
    expect(vm.inUseItems.find((item) => item.candidate.path === wtPath)?.canForceDelete).toBe(true);

    const nonForce = await cleanupIdleWorktrees({ baseRepo: repo, paths: [wtPath] }, baseDeps);
    expect(nonForce.removedCount).toBe(0);
    expect(nonForce.results[0]).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(fs.readFileSync(path.join(subrepo, 'uncommitted.txt'), 'utf8')).toBe(
      'NESTED_UNCOMMITTED_SECRET\n',
    );

    const forceRes = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [wtPath], force: true, allowUnpushed: true, deleteMergedBranches: false },
      baseDeps,
    );
    expect(forceRes.removedCount).toBe(1);
    expect(forceRes.results[0]).toMatchObject({ ok: true });
    expect(fs.existsSync(wtPath)).toBe(false);

    const directRefs = [...(await listSnapshotRefs(repo)).keys()].filter((ref) =>
      ref.startsWith('refs/cindy/worktree-recovery/direct-cleanup/'),
    );
    expect(directRefs).toHaveLength(0);
  });

  it('still classifies and batch-cleans a covered residual with clean worktrees while excluding uncovered residuals', async () => {
    const { repo, wtPath } = await createRepoWithWorktree(root, 'repo-residual-matching', 'task-match');
    const cleanWt = path.join(repo, '.cindy-worktrees', 'task-match-clean');
    const uncoveredWt = path.join(repo, '.cindy-worktrees', 'task-match-uncovered');
    git(repo, ['worktree', 'add', '-b', 'cindy/task-match-clean', cleanWt]);
    git(repo, ['worktree', 'add', '-b', 'cindy/task-match-uncovered', uncoveredWt]);
    fs.writeFileSync(path.join(wtPath, 'saved.txt'), 'identical bytes\n');
    await seedFailedRecycleResidual({
      repo,
      wtPath,
      branch: 'cindy/task-match',
      sessionId: 'sess-match',
      snapshotRef: 'refs/cindy/worktree-recovery/earlier-match',
      removingSince: Date.now() + 60_000,
    });
    await seedFailedRecycleResidual({
      repo,
      wtPath: uncoveredWt,
      branch: 'cindy/task-match-uncovered',
      sessionId: 'sess-match-uncovered',
      snapshotRef: 'refs/cindy/worktree-recovery/earlier-match-uncovered',
      removingSince: Date.now() - 60_000,
    });
    fs.writeFileSync(path.join(uncoveredWt, 'extra-after.txt'), 'KEEP_ME\n');

    expect((await verifyFailedRecycleResidual(wtPath, repo)).covered).toBe(true);
    expect((await verifyFailedRecycleResidual(uncoveredWt, repo)).covered).toBe(false);

    const scan = await listWorktreeCleanupCandidates(repo, baseDeps, {
      demand: new AbortController().signal,
      page: { forceRefresh: true },
    });
    expect(scan.items.find((item) => item.path === wtPath)).toMatchObject({
      failedRecycle: true,
      category: 'safe',
    });
    expect(scan.items.find((item) => item.path === cleanWt)).toMatchObject({
      category: 'safe',
    });
    expect(scan.items.find((item) => item.path === uncoveredWt)).toMatchObject({
      failedRecycle: true,
      category: 'caution',
    });

    const vm = computeWorktreeStorageViewModel({
      response: scan,
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    const batchPaths = vm.reclaimableItems.map((item) => item.candidate.path);
    expect([...batchPaths].sort()).toEqual([wtPath, cleanWt].sort());
    expect(vm.reclaimableItems.every((item) => item.needsForceClean === false)).toBe(true);

    const batchClean = await cleanupIdleWorktrees({ baseRepo: repo, paths: batchPaths }, baseDeps);
    expect(batchClean.removedCount).toBe(2);
    expect(batchClean.results.every((item) => item.ok)).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
    expect(fs.existsSync(cleanWt)).toBe(false);
    expect(fs.readFileSync(path.join(uncoveredWt, 'extra-after.txt'), 'utf8')).toBe('KEEP_ME\n');
  });

  it('aborts force deletion when backup fails for a dirty worktree while allowing other items in the batch to proceed', async () => {
    const { repo, wtPath: dirtyWt, headCommit } = await createRepoWithWorktree(
      root,
      'repo-backup-fail-batch',
      'task-batch-dirty',
      { 'app.txt': 'v1\n' },
    );
    const cleanWt = path.join(repo, '.cindy-worktrees', 'task-batch-clean');
    git(repo, ['worktree', 'add', '-b', 'cindy/task-batch-clean', cleanWt]);
    fs.writeFileSync(path.join(dirtyWt, 'app.txt'), 'MODIFIED_SECRET\n');
    fs.writeFileSync(path.join(dirtyWt, 'untracked.txt'), 'UNTRACKED_SECRET\n');
    git(repo, ['update-ref', 'refs/cindy/worktree-recovery', headCommit]);

    const batchRes = await cleanupIdleWorktrees(
      {
        baseRepo: repo,
        paths: [dirtyWt, cleanWt],
        force: true,
        allowUnpushed: true,
        deleteMergedBranches: false,
      },
      { ...baseDeps, listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [] },
    );
    const byPath = new Map(batchRes.results.map((item) => [item.path, item]));
    expect(batchRes.removedCount).toBe(1);
    expect(byPath.get(dirtyWt)).toMatchObject({ ok: false, skippedReason: 'failed' });
    expect(byPath.get(cleanWt)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(dirtyWt, 'app.txt'), 'utf8')).toBe('MODIFIED_SECRET\n');
    expect(fs.readFileSync(path.join(dirtyWt, 'untracked.txt'), 'utf8')).toBe('UNTRACKED_SECRET\n');
    expect(fs.existsSync(cleanWt)).toBe(false);
  });

  it('preserves normal clean worktree cleanup and automatic idle cleanup behavior', async () => {
    const { repo, wtPath: cleanWt } = await createRepoWithWorktree(
      root,
      'repo-clean-and-auto',
      'task-clean',
      { 'README.md': 'base\n' },
    );
    const cleanRes = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [cleanWt], deleteMergedBranches: true },
      { ...baseDeps, listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [] },
    );
    expect(cleanRes.removedCount).toBe(1);
    expect(cleanRes.results[0]).toMatchObject({ ok: true, branchDeleted: true });
    expect(fs.existsSync(cleanWt)).toBe(false);

    const oldDate = '2025-01-01T00:00:00Z';
    const autoRepo = path.join(root, 'repo-auto-cleanup');
    fs.mkdirSync(autoRepo, { recursive: true });
    git(autoRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(autoRepo, 'README.md'), 'old\n');
    git(autoRepo, ['add', 'README.md']);
    git(autoRepo, ['commit', '-m', 'old commit'], {
      GIT_AUTHOR_DATE: oldDate,
      GIT_COMMITTER_DATE: oldDate,
    });
    const oldIdleWt = path.join(autoRepo, '.cindy-worktrees', 'task-auto-idle');
    const oldResidualWt = path.join(autoRepo, '.cindy-worktrees', 'task-auto-residual');
    fs.mkdirSync(path.dirname(oldIdleWt), { recursive: true });
    git(autoRepo, ['worktree', 'add', '-b', 'cindy/task-auto-idle', oldIdleWt]);
    git(autoRepo, ['worktree', 'add', '-b', 'cindy/task-auto-residual', oldResidualWt]);
    await seedFailedRecycleResidual({
      repo: autoRepo,
      wtPath: oldResidualWt,
      branch: 'cindy/task-auto-residual',
      sessionId: 'sess-auto-res',
      snapshotRef: 'refs/cindy/worktree-recovery/earlier-auto',
    });
    fs.writeFileSync(path.join(oldResidualWt, 'extra.txt'), 'KEEP_IN_AUTO\n');
    const ancient = new Date('2025-01-01T00:00:00Z');
    fs.utimesSync(oldIdleWt, ancient, ancient);
    fs.utimesSync(path.join(oldIdleWt, 'README.md'), ancient, ancient);
    fs.utimesSync(oldResidualWt, ancient, ancient);

    _setWorktreeAutoCleanupPolicyStoreForTest(
      makeMemoryPolicyStore({
        overrides: {
          enabled: true,
          idleDays: 7,
          deleteMergedBranches: true,
        },
      }),
    );

    const autoRes = await runIdleWorktreeAutoCleanupIfEnabled({
      ...baseDeps,
      listKnownBaseRepos: async () => [autoRepo],
      now: () => Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    expect(autoRes).toBe(1);
    expect(fs.existsSync(oldIdleWt)).toBe(false);
    expect(fs.readFileSync(path.join(oldResidualWt, 'extra.txt'), 'utf8')).toBe('KEEP_IN_AUTO\n');
  });
});
