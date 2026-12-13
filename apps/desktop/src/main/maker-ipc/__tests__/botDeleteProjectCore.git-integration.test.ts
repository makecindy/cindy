import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, onTestFinished } from 'vitest';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import * as worktreeStore from '../../worktree/worktreeStore.js';
import {
  newRecycleRecord,
  readRecycleRecord,
  recycleJournalRoot,
  writeRecycleRecord,
} from '../../worktree/recycleJournal.js';
import {
  configureAppDataDir,
  configureUserDataDir,
  getAppDataDir,
  getUserDataDir,
} from '../../userDataPath.js';
import type { WorktreeMeta } from '../../worktree/types.js';
import { teammateWorkspaceDir } from '../botProjectMemory.js';
import { promoteBotWorkspaceToProject } from '../botDeleteProjectCore.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepoWithWorktrees(repoDir: string): Promise<{ cindyWt: string; legacyWt: string }> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), 'initial\n');
  await runGit(repoDir, ['add', 'README.md']);
  await runGit(repoDir, ['commit', '-m', 'init']);

  const cindyWt = path.join(repoDir, '.cindy-worktrees', 'task-one');
  const legacyWt = path.join(repoDir, '.xdt-worktrees', 'task-legacy');
  await fs.mkdir(path.dirname(cindyWt), { recursive: true });
  await fs.mkdir(path.dirname(legacyWt), { recursive: true });
  await runGit(repoDir, ['worktree', 'add', '-b', 'cindy/task-one', cindyWt, 'HEAD']);
  await runGit(repoDir, ['worktree', 'add', '-b', 'xdt/task-legacy', legacyWt, 'HEAD']);
  return { cindyWt, legacyWt };
}

describe('botDeleteProjectCore git worktree repair integration', () => {
  it('repairs linked git worktrees and worktree registry entries when promoting a workspace and on retry', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-wt-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    const { cindyWt, legacyWt } = await initRepoWithWorktrees(workspace);

    const storeData: Record<string, WorktreeMeta> = {
      'session-1': {
        sessionId: 'session-1',
        name: 'task-one',
        baseRepo: workspace,
        path: cindyWt,
        branch: 'cindy/task-one',
        sourceBranch: 'main',
        createdAt: '2026-12-13T00:00:00.000Z',
      },
      'session-2': {
        sessionId: 'session-2',
        name: 'task-legacy',
        baseRepo: workspace,
        path: legacyWt,
        branch: 'xdt/task-legacy',
        sourceBranch: 'main',
        createdAt: '2026-12-13T00:00:00.000Z',
      },
    };
    worktreeStore._setStoreForTests({
      get: (_k, fallback) => ({ ...fallback, ...storeData }),
      set: (_k, value) => {
        for (const key of Object.keys(storeData)) delete storeData[key];
        Object.assign(storeData, value);
      },
    });
    onTestFinished(() => worktreeStore._setStoreForTests(null));

    const promote = () =>
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-1',
        displayName: 'Aria',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      });

    const promoted = await promote();
    const retained = promoted.retainedProjectDir!;
    const retainedCindyWt = path.join(retained, '.cindy-worktrees', 'task-one');
    const retainedLegacyWt = path.join(retained, '.xdt-worktrees', 'task-legacy');

    expect(normalizeWorkingDirForStorage(await runGit(retainedCindyWt, ['rev-parse', '--show-toplevel']))).toBe(
      normalizeWorkingDirForStorage(await fs.realpath(retainedCindyWt)),
    );
    expect(normalizeWorkingDirForStorage(await runGit(retainedLegacyWt, ['rev-parse', '--show-toplevel']))).toBe(
      normalizeWorkingDirForStorage(await fs.realpath(retainedLegacyWt)),
    );
    expect(await runGit(retainedCindyWt, ['status', '--short'])).toBe('');
    const listOutput = await runGit(retained, ['worktree', 'list', '--porcelain']);
    expect(listOutput).toContain(normalizeWorkingDirForStorage(await fs.realpath(retainedCindyWt))!);
    expect(listOutput).toContain(normalizeWorkingDirForStorage(await fs.realpath(retainedLegacyWt))!);
    expect(listOutput).not.toContain(normalizeWorkingDirForStorage(workspace)!);

    expect(normalizeWorkingDirForStorage(storeData['session-1']?.baseRepo)).toBe(
      normalizeWorkingDirForStorage(retained),
    );
    expect(normalizeWorkingDirForStorage(storeData['session-1']?.path)).toBe(
      normalizeWorkingDirForStorage(retainedCindyWt),
    );
    expect(normalizeWorkingDirForStorage(storeData['session-2']?.baseRepo)).toBe(
      normalizeWorkingDirForStorage(retained),
    );
    expect(normalizeWorkingDirForStorage(storeData['session-2']?.path)).toBe(
      normalizeWorkingDirForStorage(retainedLegacyWt),
    );

    await fs.writeFile(
      path.join(retainedCindyWt, '.git'),
      `gitdir: ${normalizeWorkingDirForStorage(workspace)}/.git/worktrees/task-one\n`,
    );
    await expect(promote()).resolves.toEqual(promoted);
    expect(normalizeWorkingDirForStorage(await runGit(retainedCindyWt, ['rev-parse', '--show-toplevel']))).toBe(
      normalizeWorkingDirForStorage(await fs.realpath(retainedCindyWt)),
    );

    await runGit(retained, ['worktree', 'remove', retainedCindyWt]);
    expect(await fs.stat(retainedCindyWt).catch(() => null)).toBeNull();
  });

  it('keeps relative-path worktrees intact when promoting a workspace', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-rel-wt-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(workspace, { recursive: true });
    await runGit(workspace, ['init', '-b', 'main']);
    await fs.writeFile(path.join(workspace, 'README.md'), 'relative\n');
    await runGit(workspace, ['add', 'README.md']);
    await runGit(workspace, ['commit', '-m', 'init']);
    const relWt = path.join(workspace, '.cindy-worktrees', 'rel-one');
    await fs.mkdir(path.dirname(relWt), { recursive: true });
    await runGit(workspace, ['worktree', 'add', '-b', 'cindy/rel-one', relWt, 'HEAD']);
    const relativeGitdir = '../../../.cindy-worktrees/rel-one/.git\n';
    const relativeBacklink = 'gitdir: ../../.git/worktrees/rel-one\n';
    await fs.writeFile(path.join(workspace, '.git', 'worktrees', 'rel-one', 'gitdir'), relativeGitdir);
    await fs.writeFile(path.join(relWt, '.git'), relativeBacklink);

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    const retained = promoted.retainedProjectDir!;
    const retainedRelWt = path.join(retained, '.cindy-worktrees', 'rel-one');
    expect(await fs.readFile(path.join(retained, '.git', 'worktrees', 'rel-one', 'gitdir'), 'utf8')).toBe(
      relativeGitdir,
    );
    expect(await fs.readFile(path.join(retainedRelWt, '.git'), 'utf8')).toBe(relativeBacklink);
    expect(normalizeWorkingDirForStorage(await runGit(retainedRelWt, ['rev-parse', '--show-toplevel']))).toBe(
      normalizeWorkingDirForStorage(await fs.realpath(retainedRelWt)),
    );
  });

  it('repairs linked worktrees referencing a decoupled symlink workspace before the symlink is removed', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-sym-wt-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const decoupledTarget = path.join(root, 'decoupled-project');
    await fs.mkdir(decoupledTarget, { recursive: true });
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(path.dirname(workspace), { recursive: true });
    await fs.symlink(decoupledTarget, workspace, process.platform === 'win32' ? 'junction' : 'dir');

    const { cindyWt } = await initRepoWithWorktrees(decoupledTarget);
    const symlinkPrefix = normalizeWorkingDirForStorage(workspace)!;
    const wtGitFile = path.join(cindyWt, '.git');
    const adminGitdirFile = path.join(decoupledTarget, '.git', 'worktrees', 'task-one', 'gitdir');
    await fs.writeFile(adminGitdirFile, `${symlinkPrefix}/.cindy-worktrees/task-one/.git\n`);
    await fs.writeFile(wtGitFile, `gitdir: ${symlinkPrefix}/.git/worktrees/task-one\n`);

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => path.join(root, 'Projects'),
    });
    expect(promoted.retainedProjectDir).toBe(normalizeWorkingDirForStorage(decoupledTarget));

    await fs.rm(workspace, { force: true });
    expect(normalizeWorkingDirForStorage(await runGit(cindyWt, ['rev-parse', '--show-toplevel']))).toBe(
      normalizeWorkingDirForStorage(await fs.realpath(cindyWt)),
    );
    expect(await runGit(cindyWt, ['status', '--short'])).toBe('');
  });

  it('migrates a clean hibernated head-pin ref and record so subsequent restoring and restored transitions remain valid', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-clean-pin-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const prevUserData = getUserDataDir();
    const prevAppData = getAppDataDir();
    const isolatedProfile = path.join(root, 'user-data');
    const isolatedAppData = path.join(root, 'app-data');
    await fs.mkdir(isolatedProfile, { recursive: true });
    await fs.mkdir(isolatedAppData, { recursive: true });
    configureUserDataDir(isolatedProfile);
    configureAppDataDir(isolatedAppData);
    onTestFinished(() => {
      configureUserDataDir(prevUserData);
      configureAppDataDir(prevAppData);
    });

    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(workspace, { recursive: true });
    await runGit(workspace, ['init', '-b', 'main']);
    await fs.writeFile(path.join(workspace, 'README.md'), 'clean pin\n');
    await runGit(workspace, ['add', 'README.md']);
    await runGit(workspace, ['commit', '-m', 'init']);
    const head = await runGit(workspace, ['rev-parse', 'HEAD']);
    const tree = await runGit(workspace, ['rev-parse', 'HEAD^{tree}']);

    const oldWt = path.join(workspace, '.cindy-worktrees', 'clean-wt');
    const baseRecord = await newRecycleRecord({
      sessionId: 'clean-pin-session',
      name: 'clean-wt',
      baseRepo: workspace,
      path: oldWt,
      branch: 'cindy/clean-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    const oldDiscardedRef = `refs/cindy/worktree-recovery/${baseRecord.id}/33333333-3333-4333-8333-333333333333`;
    const oldHeadRef = `${oldDiscardedRef}-head`;
    await runGit(workspace, ['update-ref', oldDiscardedRef, head]);
    await runGit(workspace, ['update-ref', oldHeadRef, head]);
    await writeRecycleRecord({
      ...baseRecord,
      phase: 'removed',
      discardedSnapshot: { ref: oldDiscardedRef, commit: head },
      snapshot: {
        head,
        headRef: 'refs/heads/main',
        tree,
        indexTree: tree,
        commit: head,
        ref: oldHeadRef,
        indexHash: '0'.repeat(40),
      },
    });

    const deletedSubRepo = path.join(workspace, 'deleted-subrepo');
    const deletedSubWt = path.join(deletedSubRepo, '.cindy-worktrees', 'gone-wt');
    const deletedSubBase = await newRecycleRecord({
      sessionId: 'deleted-subrepo-session',
      name: 'gone-wt',
      baseRepo: deletedSubRepo,
      path: deletedSubWt,
      branch: 'cindy/gone-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:01:00.000Z',
    });
    const deletedOldDiscarded = `refs/cindy/worktree-recovery/${deletedSubBase.id}/88888888-8888-4888-8888-888888888888`;
    await writeRecycleRecord({
      ...deletedSubBase,
      phase: 'removed',
      discardedSnapshot: { ref: deletedOldDiscarded, commit: head },
      snapshot: {
        head,
        headRef: 'refs/heads/main',
        tree,
        indexTree: tree,
        commit: head,
        ref: `${deletedOldDiscarded}-head`,
        indexHash: '0'.repeat(40),
      },
    });

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    const retained = promoted.retainedProjectDir!;
    const retainedWt = path.join(retained, '.cindy-worktrees', 'clean-wt');
    const relocated = await readRecycleRecord(retainedWt, 'clean-pin-session');
    expect(relocated).not.toBeNull();
    const expectedDiscardedRef = `refs/cindy/worktree-recovery/${relocated!.id}/33333333-3333-4333-8333-333333333333`;
    const expectedHeadRef = `${expectedDiscardedRef}-head`;
    expect(relocated!.discardedSnapshot?.ref).toBe(expectedDiscardedRef);
    expect(relocated!.snapshot?.ref).toBe(expectedHeadRef);
    expect(await runGit(retained, ['rev-parse', '--verify', expectedHeadRef])).toBe(head);
    await expect(runGit(retained, ['rev-parse', '--verify', oldHeadRef])).rejects.toThrow();
    await expect(runGit(retained, ['rev-parse', '--verify', oldDiscardedRef])).rejects.toThrow();

    const retainedDeletedSubWt = path.join(retained, 'deleted-subrepo', '.cindy-worktrees', 'gone-wt');
    expect(await readRecycleRecord(retainedDeletedSubWt, 'deleted-subrepo-session')).not.toBeNull();

    await writeRecycleRecord({
      ...relocated!,
      phase: 'restoring',
      restoredGeneration: 'gen-2',
    });
    expect((await readRecycleRecord(retainedWt, 'clean-pin-session'))?.phase).toBe('restoring');
    await writeRecycleRecord({
      ...relocated!,
      phase: 'restored',
      restoredGeneration: 'gen-2',
    });
    expect((await readRecycleRecord(retainedWt, 'clean-pin-session'))?.phase).toBe('restored');
  });

  it('migrates live historical head-pin refs and avoids recreating already-released historical pins', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-history-pin-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const prevUserData = getUserDataDir();
    const prevAppData = getAppDataDir();
    const isolatedProfile = path.join(root, 'user-data');
    const isolatedAppData = path.join(root, 'app-data');
    await fs.mkdir(isolatedProfile, { recursive: true });
    await fs.mkdir(isolatedAppData, { recursive: true });
    configureUserDataDir(isolatedProfile);
    configureAppDataDir(isolatedAppData);
    onTestFinished(() => {
      configureUserDataDir(prevUserData);
      configureAppDataDir(prevAppData);
    });

    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(workspace, { recursive: true });
    await runGit(workspace, ['init', '-b', 'main']);
    await fs.writeFile(path.join(workspace, 'README.md'), 'history pin\n');
    await runGit(workspace, ['add', 'README.md']);
    await runGit(workspace, ['commit', '-m', 'init']);
    const head = await runGit(workspace, ['rev-parse', 'HEAD']);
    const tree = await runGit(workspace, ['rev-parse', 'HEAD^{tree}']);

    const sharedWt = path.join(workspace, '.cindy-worktrees', 'shared-wt');
    const liveHistBase = await newRecycleRecord({
      sessionId: 'hist-live-session',
      name: 'shared-wt',
      baseRepo: workspace,
      path: sharedWt,
      branch: 'cindy/shared-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    const liveOldDiscardedRef = `refs/cindy/worktree-recovery/${liveHistBase.id}/44444444-4444-4444-8444-444444444444`;
    const liveOldHeadRef = `${liveOldDiscardedRef}-head`;
    await runGit(workspace, ['update-ref', liveOldHeadRef, head]);
    await writeRecycleRecord({
      ...liveHistBase,
      phase: 'removed',
      discardedSnapshot: { ref: liveOldDiscardedRef, commit: head },
      snapshot: {
        head,
        headRef: 'refs/heads/main',
        tree,
        indexTree: tree,
        commit: head,
        ref: liveOldHeadRef,
        indexHash: '0'.repeat(40),
      },
    });

    const releasedHistBase = await newRecycleRecord({
      sessionId: 'hist-released-session',
      name: 'shared-wt',
      baseRepo: workspace,
      path: sharedWt,
      branch: 'cindy/shared-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:05:00.000Z',
    });
    const releasedOldDiscardedRef = `refs/cindy/worktree-recovery/${releasedHistBase.id}/55555555-5555-4555-8555-555555555555`;
    const releasedOldHeadRef = `${releasedOldDiscardedRef}-head`;
    await writeRecycleRecord({
      ...releasedHistBase,
      phase: 'removed',
      discardedSnapshot: { ref: releasedOldDiscardedRef, commit: head },
      snapshot: {
        head,
        headRef: 'refs/heads/main',
        tree,
        indexTree: tree,
        commit: head,
        ref: releasedOldHeadRef,
        indexHash: '0'.repeat(40),
      },
    });

    const currentBase = await newRecycleRecord({
      sessionId: 'current-other-session',
      name: 'shared-wt',
      baseRepo: workspace,
      path: sharedWt,
      branch: 'cindy/shared-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:10:00.000Z',
    });
    await writeRecycleRecord({
      ...currentBase,
      phase: 'restored',
      restoredGeneration: 'gen-current',
    });

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    const retained = promoted.retainedProjectDir!;
    const retainedWt = path.join(retained, '.cindy-worktrees', 'shared-wt');

    const relocatedLive = await readRecycleRecord(retainedWt, 'hist-live-session');
    expect(relocatedLive).not.toBeNull();
    const expectedLiveHeadRef = `refs/cindy/worktree-recovery/${relocatedLive!.id}/44444444-4444-4444-8444-444444444444-head`;
    expect(relocatedLive!.snapshot?.ref).toBe(expectedLiveHeadRef);
    expect(await runGit(retained, ['rev-parse', '--verify', expectedLiveHeadRef])).toBe(head);
    await expect(runGit(retained, ['rev-parse', '--verify', liveOldHeadRef])).rejects.toThrow();

    const relocatedReleased = await readRecycleRecord(retainedWt, 'hist-released-session');
    expect(relocatedReleased).not.toBeNull();
    const expectedReleasedHeadRef = `refs/cindy/worktree-recovery/${relocatedReleased!.id}/55555555-5555-4555-8555-555555555555-head`;
    expect(relocatedReleased!.snapshot?.ref).toBe(expectedReleasedHeadRef);
    await expect(runGit(retained, ['rev-parse', '--verify', expectedReleasedHeadRef])).rejects.toThrow();

    const historyFiles = await fs.readdir(path.join(recycleJournalRoot(), 'history'));
    expect(historyFiles.every((name) => name.startsWith(`${relocatedLive!.id}-`))).toBe(true);
  });

  it('migrates recovery refs for kept snapshotted records and propagates git probe errors', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-kept-snap-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const prevUserData = getUserDataDir();
    const prevAppData = getAppDataDir();
    const isolatedProfile = path.join(root, 'user-data');
    const isolatedAppData = path.join(root, 'app-data');
    await fs.mkdir(isolatedProfile, { recursive: true });
    await fs.mkdir(isolatedAppData, { recursive: true });
    configureUserDataDir(isolatedProfile);
    configureAppDataDir(isolatedAppData);
    onTestFinished(() => {
      configureUserDataDir(prevUserData);
      configureAppDataDir(prevAppData);
    });

    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(workspace, { recursive: true });
    await runGit(workspace, ['init', '-b', 'main']);
    await fs.writeFile(path.join(workspace, 'README.md'), 'snap\n');
    await runGit(workspace, ['add', 'README.md']);
    await runGit(workspace, ['commit', '-m', 'init']);
    const head = await runGit(workspace, ['rev-parse', 'HEAD']);
    const tree = await runGit(workspace, ['rev-parse', 'HEAD^{tree}']);

    const snapWt = path.join(workspace, '.cindy-worktrees', 'snap-kept');
    const snapBase = await newRecycleRecord({
      sessionId: 'kept-snap-session',
      name: 'snap-kept',
      baseRepo: workspace,
      path: snapWt,
      branch: 'cindy/snap-kept',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    const oldSnapRef = `refs/cindy/worktree-recovery/${snapBase.id}/66666666-6666-4666-8666-666666666666`;
    await runGit(workspace, ['update-ref', oldSnapRef, head]);
    await writeRecycleRecord({
      ...snapBase,
      phase: 'snapshotted',
      retryPolicy: { state: 'kept', failures: 0, failedWorkMs: 0 },
      snapshot: {
        head,
        headRef: 'refs/heads/main',
        tree,
        indexTree: tree,
        commit: head,
        ref: oldSnapRef,
        indexHash: '0'.repeat(40),
      },
    });

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    const retained = promoted.retainedProjectDir!;
    const retainedWt = path.join(retained, '.cindy-worktrees', 'snap-kept');
    const relocated = await readRecycleRecord(retainedWt, 'kept-snap-session');
    expect(relocated).not.toBeNull();
    const expectedSnapRef = `refs/cindy/worktree-recovery/${relocated!.id}/66666666-6666-4666-8666-666666666666`;
    expect(relocated!.snapshot?.ref).toBe(expectedSnapRef);
    expect(await runGit(retained, ['rev-parse', '--verify', expectedSnapRef])).toBe(head);
    await expect(runGit(retained, ['rev-parse', '--verify', oldSnapRef])).rejects.toThrow();

    const nonGitWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-broken-git');
    await fs.mkdir(nonGitWorkspace, { recursive: true });
    await fs.writeFile(path.join(nonGitWorkspace, 'README.md'), 'not a repo\n');
    const brokenWt = path.join(nonGitWorkspace, '.cindy-worktrees', 'broken-wt');
    const brokenBase = await newRecycleRecord({
      sessionId: 'broken-git-session',
      name: 'broken-wt',
      baseRepo: nonGitWorkspace,
      path: brokenWt,
      branch: 'cindy/broken-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    const brokenOldDiscarded = `refs/cindy/worktree-recovery/${brokenBase.id}/77777777-7777-4777-8777-777777777777`;
    await writeRecycleRecord({
      ...brokenBase,
      phase: 'removed',
      discardedSnapshot: { ref: brokenOldDiscarded, commit: head },
      snapshot: {
        head,
        headRef: 'refs/heads/main',
        tree,
        indexTree: tree,
        commit: head,
        ref: `${brokenOldDiscarded}-head`,
        indexHash: '0'.repeat(40),
      },
    });
    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-broken-git',
        displayName: 'BrokenGit',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      }),
    ).rejects.toThrow();
    expect(await fs.readFile(path.join(nonGitWorkspace, 'README.md'), 'utf8')).toBe('not a repo\n');
    await expect(fs.lstat(path.join(projectsRoot, 'BrokenGit'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readRecycleRecord(brokenWt, 'broken-git-session')).not.toBeNull();
  });
});
