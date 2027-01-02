import { execFile as execFileCb } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, onTestFinished } from 'vitest';

import { commitVolatileAppSession } from '../../appSessionState.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { promoteBotWorkspaceToProject } from '../botDeleteProjectCore.js';
import { teammateWorkspaceDir } from '../botProjectMemory.js';
import * as worktreeStore from '../../worktree/worktreeStore.js';
import {
  newRecycleRecord,
  readRecycleRecordById,
  writeRecycleRecord,
} from '../../worktree/recycleJournal.js';
import { physicalWorktreeKey, worktreeResourceId } from '../../worktree/resourceLock.js';
import { formatDirectoryIdentity } from '../../worktree/resourceSafety.js';
import type { WorktreeMeta } from '../../worktree/types.js';

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepoWithWorktree(repoDir: string, worktreeName: string, branch: string) {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n');
  await runGit(repoDir, ['add', 'README.md']);
  await runGit(repoDir, ['commit', '-m', 'init']);
  const wtDir = path.join(repoDir, '.cindy-worktrees', worktreeName);
  await fs.mkdir(path.dirname(wtDir), { recursive: true });
  await runGit(repoDir, ['worktree', 'add', '-b', branch, wtDir, 'HEAD']);
  return wtDir;
}

describe('promoteBotWorkspaceToProject git worktree repair', () => {
  it('repairs root and nested repo linked worktrees, registry entries, and non-active recycle records on promote', async () => {
    const prevUserData = getUserDataDir();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-git-'));
    const profileDir = path.join(root, 'profile');
    const ownerRoot = path.join(profileDir, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    await fs.mkdir(profileDir, { recursive: true });
    configureUserDataDir(profileDir);
    commitVolatileAppSession('cloud', 'owner-1', true);
    worktreeStore._setStoreForTests(null);
    onTestFinished(async () => {
      worktreeStore._setStoreForTests(null);
      configureUserDataDir(prevUserData);
      await fs.rm(root, { recursive: true, force: true });
    });

    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-git');
    const rootWt = await initRepoWithWorktree(workspace, 'wt-root', 'cindy/root');
    const nestedRepo = path.join(workspace, 'packages', 'sub');
    const nestedWt = await initRepoWithWorktree(nestedRepo, 'wt-sub', 'cindy/sub');

    const rootMeta: WorktreeMeta = {
      sessionId: 'sess-root',
      name: 'wt-root',
      path: rootWt,
      baseRepo: workspace,
      branch: 'cindy/root',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-1' },
    };
    const nestedMeta: WorktreeMeta = {
      sessionId: 'sess-sub',
      name: 'wt-sub',
      path: nestedWt,
      baseRepo: nestedRepo,
      branch: 'cindy/sub',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-1' },
    };
    await worktreeStore.set(rootMeta.sessionId, rootMeta, undefined, { syncDb: false });
    await worktreeStore.set(nestedMeta.sessionId, nestedMeta, undefined, { syncDb: false });

    const recycleRec = await newRecycleRecord({
      ...rootMeta,
      sessionId: 'sess-recycled',
      path: path.join(workspace, '.cindy-worktrees', 'wt-kept'),
    });
    const keptRecord = {
      ...recycleRec,
      phase: 'pending' as const,
      retryPolicy: { state: 'kept' as const, failures: 1, failedWorkMs: 10 },
    };
    await writeRecycleRecord(keptRecord);

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-git',
      displayName: 'Git Companion',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(promoted.retainedProjectDir).toBeTruthy();
    const targetDir = promoted.retainedProjectDir!;
    const nextRootWt = path.join(targetDir, '.cindy-worktrees', 'wt-root');
    const nextNestedRepo = path.join(targetDir, 'packages', 'sub');
    const nextNestedWt = path.join(nextNestedRepo, '.cindy-worktrees', 'wt-sub');

    expect(await runGit(nextRootWt, ['status', '--porcelain'])).toBe('');
    expect(await runGit(nextRootWt, ['rev-parse', '--show-toplevel'])).toBe(await fs.realpath(nextRootWt));
    expect(await runGit(nextNestedWt, ['status', '--porcelain'])).toBe('');
    expect(await runGit(nextNestedWt, ['rev-parse', '--show-toplevel'])).toBe(await fs.realpath(nextNestedWt));

    expect(worktreeStore.get('sess-root')?.baseRepo).toBe(targetDir);
    expect(worktreeStore.get('sess-root')?.path).toBe(nextRootWt);
    expect(worktreeStore.get('sess-sub')?.baseRepo).toBe(nextNestedRepo);
    expect(worktreeStore.get('sess-sub')?.path).toBe(nextNestedWt);

    const newKeptPath = path.join(targetDir, '.cindy-worktrees', 'wt-kept');
    const newKeptId = worktreeResourceId(await physicalWorktreeKey(newKeptPath));
    expect(await readRecycleRecordById(keptRecord.id)).toBeNull();
    const movedRecycle = await readRecycleRecordById(newKeptId);
    expect(movedRecycle?.meta.path).toBe(newKeptPath);
    expect(movedRecycle?.meta.baseRepo).toBe(targetDir);

    const retried = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-git',
      displayName: 'Git Companion',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(retried.retainedProjectDir).toBe(targetDir);
    expect(await runGit(nextRootWt, ['status', '--porcelain'])).toBe('');
  });

  it('repairs linked worktrees and relocates snapshotted recovery refs across EXDEV cross-device copy', async () => {
    const prevUserData = getUserDataDir();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-exdev-git-'));
    const profileDir = path.join(root, 'profile');
    const ownerRoot = path.join(profileDir, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    await fs.mkdir(profileDir, { recursive: true });
    configureUserDataDir(profileDir);
    commitVolatileAppSession('cloud', 'owner-1', true);
    worktreeStore._setStoreForTests(null);
    const rawRename = fs.rename.bind(fs);
    const renameSpy = (await import('vitest')).vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(from)) === 'workspace' && path.dirname(String(to)) === projectsRoot) {
        throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      }
      return rawRename(from, to);
    });
    onTestFinished(async () => {
      renameSpy.mockRestore();
      worktreeStore._setStoreForTests(null);
      configureUserDataDir(prevUserData);
      await fs.rm(root, { recursive: true, force: true });
    });

    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-exdev');
    const wtDir = await initRepoWithWorktree(workspace, 'wt-exdev', 'cindy/exdev');
    const headCommit = await runGit(workspace, ['rev-parse', 'HEAD']);
    const baseRecord = await newRecycleRecord({
      sessionId: 'sess-snap',
      name: 'wt-exdev',
      path: wtDir,
      baseRepo: workspace,
      branch: 'cindy/exdev',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-1' },
    });
    const oldRef = `refs/cindy/worktree-recovery/${baseRecord.id}/11111111-1111-4111-8111-111111111111`;
    await runGit(workspace, ['update-ref', oldRef, headCommit]);
    await writeRecycleRecord({
      ...baseRecord,
      phase: 'snapshotted',
      retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 },
      snapshot: {
        head: headCommit,
        headRef: 'refs/heads/cindy/exdev',
        tree: await runGit(workspace, ['rev-parse', 'HEAD^{tree}']),
        indexTree: await runGit(workspace, ['rev-parse', 'HEAD^{tree}']),
        commit: headCommit,
        ref: oldRef,
        indexHash: '0'.repeat(40),
      },
    });

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-exdev',
      displayName: 'Exdev Companion',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(promoted.retainedProjectDir).toBeTruthy();
    const targetDir = promoted.retainedProjectDir!;
    const nextWt = path.join(targetDir, '.cindy-worktrees', 'wt-exdev');
    expect(await runGit(nextWt, ['status', '--porcelain'])).toBe('');

    const newId = worktreeResourceId(await physicalWorktreeKey(nextWt));
    const relocated = await readRecycleRecordById(newId);
    expect(relocated?.snapshot?.ref).toBe(
      `refs/cindy/worktree-recovery/${newId}/11111111-1111-4111-8111-111111111111`,
    );
    expect(await runGit(targetDir, ['rev-parse', '--verify', relocated!.snapshot!.ref])).toBe(headCommit);
    await expect(runGit(targetDir, ['rev-parse', '--verify', oldRef])).rejects.toThrow();
  });

  it('persists verified EXDEV copy directory identities across retry when interrupted after settleMove', async () => {
    const prevUserData = getUserDataDir();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-exdev-retry-'));
    const profileDir = path.join(root, 'profile');
    const ownerRoot = path.join(profileDir, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    await fs.mkdir(profileDir, { recursive: true });
    configureUserDataDir(profileDir);
    commitVolatileAppSession('cloud', 'owner-1', true);
    worktreeStore._setStoreForTests(null);
    const rawRename = fs.rename.bind(fs);
    const renameSpy = (await import('vitest')).vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(from)) === 'workspace' && path.dirname(String(to)) === projectsRoot) {
        throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      }
      return rawRename(from, to);
    });
    onTestFinished(async () => {
      renameSpy.mockRestore();
      worktreeStore._setStoreForTests(null);
      configureUserDataDir(prevUserData);
      await fs.rm(root, { recursive: true, force: true });
    });

    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-exdev-retry');
    const wtDir = await initRepoWithWorktree(workspace, 'wt-retry', 'cindy/retry');
    const originalIdentity = formatDirectoryIdentity(await fs.lstat(wtDir, { bigint: true }));
    const baseRecord = await newRecycleRecord({
      sessionId: 'sess-retry',
      name: 'wt-retry',
      path: wtDir,
      baseRepo: workspace,
      branch: 'cindy/retry',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-1' },
    });
    await writeRecycleRecord({
      ...baseRecord,
      phase: 'pending',
      directoryIdentity: originalIdentity,
      retryPolicy: { state: 'kept', failures: 1, failedWorkMs: 10 },
    });

    let shouldInterrupt = true;
    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-exdev-retry',
        displayName: 'Exdev Retry',
        assertCurrent: () => {
          if (shouldInterrupt && !existsSync(workspace)) {
            shouldInterrupt = false;
            throw new Error('interrupted-after-move');
          }
        },
        projectCreationRoot: async () => projectsRoot,
      }),
    ).rejects.toThrow('interrupted-after-move');

    const retried = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-exdev-retry',
      displayName: 'Exdev Retry',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(retried.retainedProjectDir).toBeTruthy();
    const nextWt = path.join(retried.retainedProjectDir!, '.cindy-worktrees', 'wt-retry');
    const copiedIdentity = formatDirectoryIdentity(await fs.lstat(nextWt, { bigint: true }));
    expect(copiedIdentity).not.toBe(originalIdentity);
    const newId = worktreeResourceId(await physicalWorktreeKey(nextWt));
    const relocated = await readRecycleRecordById(newId);
    expect(relocated?.directoryIdentity).toBe(copiedIdentity);
  });

  it('preserves snapshot.ref for paused snapshotted records with losslessVerify.lfsTree so LFS recovery objects remain reachable', async () => {
    const prevUserData = getUserDataDir();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-lfs-git-'));
    const profileDir = path.join(root, 'profile');
    const ownerRoot = path.join(profileDir, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    await fs.mkdir(profileDir, { recursive: true });
    configureUserDataDir(profileDir);
    commitVolatileAppSession('cloud', 'owner-1', true);
    worktreeStore._setStoreForTests(null);
    onTestFinished(async () => {
      worktreeStore._setStoreForTests(null);
      configureUserDataDir(prevUserData);
      await fs.rm(root, { recursive: true, force: true });
    });

    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-lfs');
    const wtDir = await initRepoWithWorktree(workspace, 'wt-lfs', 'cindy/lfs');
    const headCommit = await runGit(workspace, ['rev-parse', 'HEAD']);
    const headTree = await runGit(workspace, ['rev-parse', 'HEAD^{tree}']);
    const baseRecord = await newRecycleRecord({
      sessionId: 'sess-lfs',
      name: 'wt-lfs',
      path: wtDir,
      baseRepo: workspace,
      branch: 'cindy/lfs',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-1' },
    });
    const oldRef = `refs/cindy/worktree-recovery/${baseRecord.id}/22222222-2222-4222-8222-222222222222`;
    await runGit(workspace, ['update-ref', oldRef, headCommit]);
    await writeRecycleRecord({
      ...baseRecord,
      phase: 'snapshotted',
      retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 10 },
      losslessVerify: { preserveBranch: true, lfsTree: headTree },
      snapshot: {
        head: headCommit,
        headRef: 'refs/heads/cindy/lfs',
        tree: headTree,
        indexTree: headTree,
        commit: headCommit,
        ref: oldRef,
        indexHash: '0'.repeat(40),
      },
    });

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-lfs',
      displayName: 'LFS Companion',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(promoted.retainedProjectDir).toBeTruthy();
    const targetDir = promoted.retainedProjectDir!;
    const nextWt = path.join(targetDir, '.cindy-worktrees', 'wt-lfs');
    const newId = worktreeResourceId(await physicalWorktreeKey(nextWt));
    const relocated = await readRecycleRecordById(newId);
    expect(relocated?.snapshot?.ref).toBe(oldRef);
    expect(relocated?.losslessVerify?.lfsTree).toBe(headTree);
    expect(await runGit(targetDir, ['rev-parse', '--verify', oldRef])).toBe(headCommit);
  });
});
