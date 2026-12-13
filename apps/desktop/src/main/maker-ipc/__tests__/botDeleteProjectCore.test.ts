import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths.js';
import { teammateWorkspaceDir } from '../botProjectMemory.js';
import {
  detachTeammateModelFromProjectAutomations,
  promoteBotWorkspaceToProject,
  resolveBotDeletionOptions,
} from '../botDeleteProjectCore.js';
import { repairMovedRepoWorktreeLinks } from '../botDeleteWorktreeRepairCore.js';
import * as worktreeStore from '../../worktree/worktreeStore.js';
import {
  InvalidRecycleRecordError,
  newRecycleRecord,
  readRecycleRecord,
  recycleJournalRoot,
  writeRecycleRecord,
} from '../../worktree/recycleJournal.js';
import {
  physicalWorktreeKey,
  worktreeResourceId,
} from '../../worktree/resourceLock.js';
import { formatDirectoryIdentity } from '../../worktree/resourceSafety.js';
import { acquireWorktreeRuntimeLease, releaseWorktreeRuntimeLease } from '../../worktree/runtimeLeases.js';
import {
  configureAppDataDir,
  configureUserDataDir,
  getAppDataDir,
  getUserDataDir,
} from '../../userDataPath.js';
import type { WorktreeMeta } from '../../worktree/types.js';

describe('botDeleteProjectCore', () => {
  it('defaults deletion to full purge and worktree recycling', () => {
    expect(resolveBotDeletionOptions({})).toEqual({
      keepLocalProject: false,
      keepTaskHistory: false,
      worktreeDisposition: 'recycle',
    });
    expect(resolveBotDeletionOptions({ keepLocalProject: true })).toEqual({
      keepLocalProject: true,
      keepTaskHistory: true,
      worktreeDisposition: 'retain',
    });
    expect(resolveBotDeletionOptions({ keepLocalProject: false, keepTaskHistory: true })).toEqual({
      keepLocalProject: false,
      keepTaskHistory: false,
      worktreeDisposition: 'recycle',
    });
    expect(resolveBotDeletionOptions({ keepTaskHistory: true, worktreeDisposition: 'retain' })).toEqual({
      keepLocalProject: false,
      keepTaskHistory: true,
      worktreeDisposition: 'retain',
    });
  });

  it('strips followTeammateModel from project schedules without altering other fields', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-auto-detach-'));
    onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
    expect(await detachTeammateModelFromProjectAutomations(dir)).toBe(false);

    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({
      version: 1,
      schedules: [
        { id: 's-1', name: 'Daily', followTeammateModel: true, prompt: 'check' },
        { id: 's-2', name: 'Pinned', model: 'm-1', prompt: 'run' },
      ],
    }));

    expect(await detachTeammateModelFromProjectAutomations(dir)).toBe(true);
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved.schedules).toEqual([
      { id: 's-1', name: 'Daily', prompt: 'check' },
      { id: 's-2', name: 'Pinned', model: 'm-1', prompt: 'run' },
    ]);
    expect(await detachTeammateModelFromProjectAutomations(dir)).toBe(false);
  });

  it('moves an owned workspace into projectCreationRoot with collision numbering and detaches teammate model', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-workspace-'));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(path.join(workspace, ...PROJECT_AUTOMATION_REL_SEGMENTS.slice(0, -1)), { recursive: true });
    await fs.writeFile(path.join(workspace, 'README.md'), 'hello');
    await fs.writeFile(
      path.join(workspace, ...PROJECT_AUTOMATION_REL_SEGMENTS),
      JSON.stringify({ version: 1, schedules: [{ id: 's-1', followTeammateModel: true }] }),
    );
    await fs.mkdir(path.join(projectsRoot, 'Aria'), { recursive: true });

    const promote = () => promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });

    const promoted = await promote();
    expect(promoted.oldProjectDir).toBe(workspace);
    expect(promoted.retainedProjectDir).toBe(normalizeWorkingDirForStorage(path.join(projectsRoot, 'Aria-2')));
    await expect(promote()).resolves.toEqual(promoted);
    expect(await fs.readFile(path.join(promoted.retainedProjectDir!, 'README.md'), 'utf8')).toBe('hello');
    const schedules = JSON.parse(
      await fs.readFile(path.join(promoted.retainedProjectDir!, ...PROJECT_AUTOMATION_REL_SEGMENTS), 'utf8'),
    );
    expect(schedules.schedules[0].followTeammateModel).toBeUndefined();
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps an already-decoupled symlinked workspace in place outside the owners tree', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-symlink-'));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const decoupledTarget = path.join(root, 'existing-project');
    await fs.mkdir(path.join(decoupledTarget, ...PROJECT_AUTOMATION_REL_SEGMENTS.slice(0, -1)), { recursive: true });
    await fs.writeFile(path.join(decoupledTarget, 'notes.txt'), 'decoupled');
    await fs.writeFile(
      path.join(decoupledTarget, ...PROJECT_AUTOMATION_REL_SEGMENTS),
      JSON.stringify({ version: 1, schedules: [{ id: 's-1', followTeammateModel: true }] }),
    );
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(path.dirname(workspace), { recursive: true });
    await fs.symlink(decoupledTarget, workspace, process.platform === 'win32' ? 'junction' : 'dir');

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => path.join(root, 'Projects'),
    });

    const expectedRealTarget = await fs.realpath(decoupledTarget);
    expect(promoted.retainedProjectDir).toBe(normalizeWorkingDirForStorage(expectedRealTarget));
    expect(await fs.readFile(path.join(expectedRealTarget, 'notes.txt'), 'utf8')).toBe('decoupled');
    const schedules = JSON.parse(
      await fs.readFile(path.join(expectedRealTarget, ...PROJECT_AUTOMATION_REL_SEGMENTS), 'utf8'),
    );
    expect(schedules.schedules[0].followTeammateModel).toBeUndefined();
  });

  it('returns null retainedProjectDir when the companion workspace does not exist', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-missing-'));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-missing',
      displayName: 'Ghost',
      assertCurrent: () => {},
      projectCreationRoot: async () => path.join(root, 'Projects'),
    });

    expect(promoted.retainedProjectDir).toBeNull();
  });

  it('refuses to overwrite external or symlinked targets and preserves relative gitdir links', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-containment-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const oldRepo = path.join(root, 'owners', 'owner-1', 'bots', 'bot-1', 'workspace');
    const newRepo = path.join(root, 'Projects', 'Aria');
    const outsideDir = path.join(root, 'outside');
    const outsideGitFile = path.join(outsideDir, '.git');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(outsideGitFile, `gitdir: ${oldRepo}/.git/worktrees/evil\n`);

    const worktreesAdmin = path.join(newRepo, '.git', 'worktrees');
    await fs.mkdir(path.join(worktreesAdmin, 'evil'), { recursive: true });
    await fs.writeFile(path.join(worktreesAdmin, 'evil', 'gitdir'), `${outsideGitFile}\n`);

    await fs.mkdir(path.join(worktreesAdmin, 'traversal'), { recursive: true });
    await fs.writeFile(
      path.join(worktreesAdmin, 'traversal', 'gitdir'),
      `${oldRepo}/../outside/.git\n`,
    );

    const symlinkDir = path.join(newRepo, '.cindy-worktrees', 'linked');
    await fs.mkdir(path.dirname(symlinkDir), { recursive: true });
    await fs.symlink(outsideDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.mkdir(path.join(worktreesAdmin, 'symlink-wt'), { recursive: true });
    await fs.writeFile(
      path.join(worktreesAdmin, 'symlink-wt', 'gitdir'),
      `${oldRepo}/.cindy-worktrees/linked/.git\n`,
    );

    const relativeWt = path.join(newRepo, '.cindy-worktrees', 'rel');
    await fs.mkdir(relativeWt, { recursive: true });
    await fs.writeFile(path.join(relativeWt, '.git'), 'gitdir: ../../.git/worktrees/rel\n');
    await fs.mkdir(path.join(worktreesAdmin, 'rel'), { recursive: true });
    await fs.writeFile(
      path.join(worktreesAdmin, 'rel', 'gitdir'),
      '../../../.cindy-worktrees/rel/.git\n',
    );

    const submoduleDir = path.join(newRepo, 'deps', 'sub');
    await fs.mkdir(submoduleDir, { recursive: true });
    await fs.writeFile(path.join(submoduleDir, '.git'), 'gitdir: ../../.git/modules/deps/sub\n');
    await fs.mkdir(path.join(worktreesAdmin, 'spoof-sub'), { recursive: true });
    await fs.writeFile(
      path.join(worktreesAdmin, 'spoof-sub', 'gitdir'),
      `${oldRepo}/deps/sub/.git\n`,
    );

    const repaired = await repairMovedRepoWorktreeLinks(newRepo, [oldRepo], () => {});
    expect(repaired).toBe(0);
    expect(await fs.readFile(outsideGitFile, 'utf8')).toBe(
      `gitdir: ${oldRepo}/.git/worktrees/evil\n`,
    );
    expect(await fs.readFile(path.join(worktreesAdmin, 'rel', 'gitdir'), 'utf8')).toBe(
      '../../../.cindy-worktrees/rel/.git\n',
    );
    expect(await fs.readFile(path.join(submoduleDir, '.git'), 'utf8')).toBe(
      'gitdir: ../../.git/modules/deps/sub\n',
    );
    expect(await fs.readFile(path.join(worktreesAdmin, 'spoof-sub', 'gitdir'), 'utf8')).toBe(
      `${oldRepo}/deps/sub/.git\n`,
    );
  });

  it('repairs nested subrepos relocated via worktreeStore during workspace promotion', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-nested-subrepo-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    const oldSubRepo = path.join(workspace, 'packages', 'sub');
    const oldSubWt = path.join(oldSubRepo, '.cindy-worktrees', 'wt-sub');
    await fs.mkdir(path.join(oldSubRepo, '.git', 'worktrees', 'wt-sub'), { recursive: true });
    await fs.mkdir(oldSubWt, { recursive: true });
    const oldSubPosix = normalizeWorkingDirForStorage(oldSubRepo)!;
    await fs.writeFile(
      path.join(oldSubRepo, '.git', 'worktrees', 'wt-sub', 'gitdir'),
      `${oldSubPosix}/.cindy-worktrees/wt-sub/.git\n`,
    );
    await fs.writeFile(
      path.join(oldSubWt, '.git'),
      `gitdir: ${oldSubPosix}/.git/worktrees/wt-sub\n`,
    );

    const storeData: Record<string, WorktreeMeta> = {
      'nested-session': {
        sessionId: 'nested-session',
        name: 'wt-sub',
        baseRepo: oldSubRepo,
        path: oldSubWt,
        branch: 'cindy/wt-sub',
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

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    const retainedSubRepo = path.join(promoted.retainedProjectDir!, 'packages', 'sub');
    const retainedSubPosix = normalizeWorkingDirForStorage(retainedSubRepo)!;
    expect(normalizeWorkingDirForStorage(storeData['nested-session']?.baseRepo)).toBe(retainedSubPosix);
    expect(normalizeWorkingDirForStorage(storeData['nested-session']?.path)).toBe(
      `${retainedSubPosix}/.cindy-worktrees/wt-sub`,
    );
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.git', 'worktrees', 'wt-sub', 'gitdir'), 'utf8'),
    ).toBe(`${retainedSubPosix}/.cindy-worktrees/wt-sub/.git\n`);
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.cindy-worktrees', 'wt-sub', '.git'), 'utf8'),
    ).toBe(`gitdir: ${retainedSubPosix}/.git/worktrees/wt-sub\n`);

    await fs.writeFile(
      path.join(retainedSubRepo, '.cindy-worktrees', 'wt-sub', '.git'),
      `gitdir: ${oldSubPosix}/.git/worktrees/wt-sub\n`,
    );
    await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.cindy-worktrees', 'wt-sub', '.git'), 'utf8'),
    ).toBe(`gitdir: ${retainedSubPosix}/.git/worktrees/wt-sub\n`);
  });

  it('preserves user-owned .git.bak files when repairing moved linked worktrees', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-bak-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const oldRepo = path.join(root, 'owners', 'owner-1', 'bots', 'bot-1', 'workspace');
    const newRepo = path.join(root, 'Projects', 'Aria');
    const oldPosix = normalizeWorkingDirForStorage(oldRepo)!;
    const newPosix = normalizeWorkingDirForStorage(newRepo)!;
    const wtDir = path.join(newRepo, '.cindy-worktrees', 'wt-bak');
    const adminDir = path.join(newRepo, '.git', 'worktrees', 'wt-bak');
    await fs.mkdir(wtDir, { recursive: true });
    await fs.mkdir(adminDir, { recursive: true });
    await fs.writeFile(path.join(adminDir, 'gitdir'), `${oldPosix}/.cindy-worktrees/wt-bak/.git\n`);
    await fs.writeFile(path.join(wtDir, '.git'), `gitdir: ${oldPosix}/.git/worktrees/wt-bak\n`);
    await fs.writeFile(path.join(wtDir, '.git.bak'), 'user backup\n');

    expect(await repairMovedRepoWorktreeLinks(newRepo, [oldRepo], () => {})).toBe(1);
    expect(await fs.readFile(path.join(wtDir, '.git.bak'), 'utf8')).toBe('user backup\n');
    expect(await fs.readFile(path.join(wtDir, '.git'), 'utf8')).toBe(
      `gitdir: ${newPosix}/.git/worktrees/wt-bak\n`,
    );
  });

  it('propagates worktree registry relocation failures instead of silently continuing promotion', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-store-fail-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'README.md'), 'hello');

    worktreeStore._setStoreForTests({
      get: () => {
        throw new Error('registry disk error');
      },
      set: () => {},
    });
    onTestFinished(() => worktreeStore._setStoreForTests(null));

    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-1',
        displayName: 'Aria',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      }),
    ).rejects.toThrow('registry disk error');
    expect(await fs.readFile(path.join(workspace, 'README.md'), 'utf8')).toBe('hello');
    await expect(fs.lstat(path.join(projectsRoot, 'Aria'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(path.dirname(workspace), '.cindy-retained-project'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('migrates hibernated and completed clean-restore recycle records while rejecting destination conflicts', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recycle-move-')));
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
    await fs.writeFile(path.join(workspace, 'README.md'), 'hello');

    const oldWtPath = path.join(workspace, '.cindy-worktrees', 'hibernated-1');
    const baseRecord = await newRecycleRecord({
      sessionId: 'hibernated-session',
      name: 'hibernated-1',
      baseRepo: workspace,
      path: oldWtPath,
      branch: 'cindy/hibernated-1',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    const hibernatedRecord = {
      ...baseRecord,
      phase: 'removed' as const,
      snapshot: {
        head: 'a'.repeat(40),
        headRef: 'refs/heads/cindy/hibernated-1',
        tree: 'b'.repeat(40),
        indexTree: 'c'.repeat(40),
        commit: 'd'.repeat(40),
        ref: `refs/cindy/worktree-recovery/${baseRecord.id}/11111111-1111-4111-8111-111111111111`,
        indexHash: 'e'.repeat(40),
        untracked: true as const,
      },
    };
    await writeRecycleRecord(hibernatedRecord);

    const oldRestoredWtPath = path.join(workspace, '.cindy-worktrees', 'clean-restored');
    const restoredBase = await newRecycleRecord({
      sessionId: 'clean-restored-session',
      name: 'clean-restored',
      baseRepo: workspace,
      path: oldRestoredWtPath,
      branch: 'cindy/clean-restored',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    const cleanRef = `refs/cindy/worktree-recovery/${restoredBase.id}/22222222-2222-4222-8222-222222222222`;
    await writeRecycleRecord({
      ...restoredBase,
      phase: 'restored',
      restoredGeneration: 'gen-restored-1',
      discardedSnapshot: { ref: cleanRef, commit: 'f'.repeat(40) },
      snapshot: {
        head: 'a'.repeat(40),
        headRef: 'refs/heads/cindy/clean-restored',
        tree: 'b'.repeat(40),
        indexTree: 'c'.repeat(40),
        commit: 'a'.repeat(40),
        ref: `${cleanRef}-head`,
        indexHash: 'e'.repeat(40),
      },
    });

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    const retainedWtPath = path.join(promoted.retainedProjectDir!, '.cindy-worktrees', 'hibernated-1');
    const relocated = await readRecycleRecord(retainedWtPath, 'hibernated-session');
    expect(relocated).not.toBeNull();
    expect(normalizeWorkingDirForStorage(relocated?.meta.baseRepo)).toBe(promoted.retainedProjectDir);
    expect(normalizeWorkingDirForStorage(relocated?.meta.path)).toBe(
      normalizeWorkingDirForStorage(retainedWtPath),
    );
    expect(relocated?.snapshot?.commit).toBe('d'.repeat(40));
    expect(await readRecycleRecord(oldWtPath, 'hibernated-session')).toBeNull();

    const retainedRestoredWt = path.join(promoted.retainedProjectDir!, '.cindy-worktrees', 'clean-restored');
    const relocatedRestored = await readRecycleRecord(retainedRestoredWt, 'clean-restored-session');
    expect(relocatedRestored?.phase).toBe('restored');
    expect(relocatedRestored?.discardedSnapshot?.ref).toBe(
      `refs/cindy/worktree-recovery/${relocatedRestored?.id}/22222222-2222-4222-8222-222222222222`,
    );
    expect(relocatedRestored?.snapshot?.ref).toBe(`${relocatedRestored?.discardedSnapshot?.ref}-head`);

    const conflictWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-conflict');
    await fs.mkdir(conflictWorkspace, { recursive: true });
    await fs.writeFile(path.join(conflictWorkspace, 'README.md'), 'conflict');
    const conflictOldWt = path.join(conflictWorkspace, '.cindy-worktrees', 'wt-clash');
    const conflictRecord = await newRecycleRecord({
      sessionId: 'bot-conflict-session',
      name: 'wt-clash',
      baseRepo: conflictWorkspace,
      path: conflictOldWt,
      branch: 'cindy/wt-clash',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    await writeRecycleRecord({ ...conflictRecord, phase: 'removed' });

    const targetDir = path.join(projectsRoot, 'Conflict');
    const existingTargetWt = path.join(targetDir, '.cindy-worktrees', 'wt-clash');
    const unrelatedTarget = await newRecycleRecord({
      sessionId: 'unrelated-existing-session',
      name: 'wt-clash',
      baseRepo: targetDir,
      path: existingTargetWt,
      branch: 'cindy/wt-clash',
      sourceBranch: 'main',
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    await writeRecycleRecord({ ...unrelatedTarget, phase: 'removed' });

    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-conflict',
        displayName: 'Conflict',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      }),
    ).rejects.toThrow('RETAINED_WORKTREE_JOURNAL_CONFLICT');
    expect((await readRecycleRecord(existingTargetWt))?.meta.sessionId).toBe(
      'unrelated-existing-session',
    );
    expect(await fs.readFile(path.join(conflictWorkspace, 'README.md'), 'utf8')).toBe('conflict');
    await expect(fs.lstat(targetDir)).rejects.toMatchObject({ code: 'ENOENT' });

    const activeWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-active-recycle');
    await fs.mkdir(activeWorkspace, { recursive: true });
    await fs.writeFile(path.join(activeWorkspace, 'README.md'), 'active-recycle');
    const activeWt = path.join(activeWorkspace, '.cindy-worktrees', 'wt-restoring');
    const activeRecord = await newRecycleRecord({
      sessionId: 'restoring-session',
      name: 'wt-restoring',
      baseRepo: activeWorkspace,
      path: activeWt,
      branch: 'cindy/wt-restoring',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    await writeRecycleRecord({ ...activeRecord, phase: 'restoring' });
    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-active-recycle',
        displayName: 'ActiveRecycle',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      }),
    ).rejects.toThrow('WORKTREE_RECYCLE_IN_PROGRESS');
    expect(await fs.readFile(path.join(activeWorkspace, 'README.md'), 'utf8')).toBe('active-recycle');
    await expect(fs.lstat(path.join(projectsRoot, 'ActiveRecycle'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(recycleJournalRoot()).toBe(path.join(isolatedProfile, 'worktree-recycle'));
  });

  it('repairs database-only nested subrepos passed via sessionWorktreePaths without registry entries', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-db-only-subrepo-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    const oldSubRepo = path.join(workspace, 'packages', 'db-only');
    const oldSubWt = path.join(oldSubRepo, '.cindy-worktrees', 'wt-db');
    await fs.mkdir(path.join(oldSubRepo, '.git', 'worktrees', 'wt-db'), { recursive: true });
    await fs.mkdir(oldSubWt, { recursive: true });
    const oldSubPosix = normalizeWorkingDirForStorage(oldSubRepo)!;
    await fs.writeFile(
      path.join(oldSubRepo, '.git', 'worktrees', 'wt-db', 'gitdir'),
      `${oldSubPosix}/.cindy-worktrees/wt-db/.git\n`,
    );
    await fs.writeFile(
      path.join(oldSubWt, '.git'),
      `gitdir: ${oldSubPosix}/.git/worktrees/wt-db\n`,
    );

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'Aria',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
      sessionWorktreePaths: [oldSubWt],
    });
    const retainedSubRepo = path.join(promoted.retainedProjectDir!, 'packages', 'db-only');
    const retainedSubPosix = normalizeWorkingDirForStorage(retainedSubRepo)!;
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.git', 'worktrees', 'wt-db', 'gitdir'), 'utf8'),
    ).toBe(`${retainedSubPosix}/.cindy-worktrees/wt-db/.git\n`);
    expect(
      await fs.readFile(path.join(retainedSubRepo, '.cindy-worktrees', 'wt-db', '.git'), 'utf8'),
    ).toBe(`gitdir: ${retainedSubPosix}/.git/worktrees/wt-db\n`);
  });

  it('propagates permission errors while reading .git/worktrees instead of silently skipping repair', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-eacces-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const oldRepo = path.join(root, 'old');
    const newRepo = path.join(root, 'new');
    const worktreesAdmin = path.join(newRepo, '.git', 'worktrees');
    await fs.mkdir(worktreesAdmin, { recursive: true });
    await fs.chmod(worktreesAdmin, 0o000);
    onTestFinished(() => fs.chmod(worktreesAdmin, 0o755).catch(() => {}));

    await expect(repairMovedRepoWorktreeLinks(newRepo, [oldRepo], () => {})).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('relocates explicitly kept pending recycle records while rejecting corrupt records for affected worktrees before moving', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-recycle-kept-corrupt-')));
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
    const keptWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-kept');
    await fs.mkdir(keptWorkspace, { recursive: true });
    await fs.writeFile(path.join(keptWorkspace, 'README.md'), 'kept');
    const keptOldWt = path.join(keptWorkspace, '.cindy-worktrees', 'wt-kept');
    await fs.mkdir(keptOldWt, { recursive: true });
    const keptOldIdentity = formatDirectoryIdentity(await fs.lstat(keptOldWt, { bigint: true }));
    const keptBase = await newRecycleRecord({
      sessionId: 'kept-session',
      name: 'wt-kept',
      baseRepo: keptWorkspace,
      path: keptOldWt,
      branch: 'cindy/wt-kept',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    await writeRecycleRecord({
      ...keptBase,
      phase: 'pending',
      directoryIdentity: keptOldIdentity,
      retryPolicy: { state: 'kept', failures: 0, failedWorkMs: 0 },
    });

    const legacyOldWt = path.join(keptWorkspace, '.cindy-worktrees', 'wt-legacy-keep');
    await fs.mkdir(legacyOldWt, { recursive: true });
    const legacyBase = await newRecycleRecord({
      sessionId: 'legacy-kept-session',
      name: 'wt-legacy-keep',
      baseRepo: keptWorkspace,
      path: legacyOldWt,
      branch: 'cindy/wt-legacy-keep',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:01:00.000Z',
    });
    await writeRecycleRecord({
      ...legacyBase,
      phase: 'pending',
      reason: 'keep-sentinel',
      directoryIdentity: '999:999:1',
    });

    const dormantOldWt = path.join(keptWorkspace, '.cindy-worktrees', 'wt-dormant');
    await fs.mkdir(dormantOldWt, { recursive: true });
    const dormantBase = await newRecycleRecord({
      sessionId: 'dormant-session',
      name: 'wt-dormant',
      baseRepo: keptWorkspace,
      path: dormantOldWt,
      branch: 'cindy/wt-dormant',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:02:00.000Z',
      pendingCommit: 'a'.repeat(40),
    });
    await writeRecycleRecord({
      ...dormantBase,
      phase: 'pending',
    });

    const promotedKept = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-kept',
      displayName: 'KeptBot',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
      moveDirectory: async (source, target) => {
        await fs.cp(source, target, { recursive: true, verbatimSymlinks: true });
        await fs.rm(source, { recursive: true, force: true });
        return true;
      },
    });
    const keptRetainedWt = path.join(promotedKept.retainedProjectDir!, '.cindy-worktrees', 'wt-kept');
    const keptNewIdentity = formatDirectoryIdentity(await fs.lstat(keptRetainedWt, { bigint: true }));
    expect(keptNewIdentity).not.toBe(keptOldIdentity);
    const relocatedKept = await readRecycleRecord(keptRetainedWt, 'kept-session');
    expect(relocatedKept?.phase).toBe('pending');
    expect(relocatedKept?.retryPolicy?.state).toBe('kept');
    expect(relocatedKept?.directoryIdentity).toBe(keptNewIdentity);
    expect(normalizeWorkingDirForStorage(relocatedKept?.meta.path)).toBe(
      normalizeWorkingDirForStorage(keptRetainedWt),
    );
    expect(await readRecycleRecord(keptOldWt, 'kept-session')).toBeNull();

    const legacyRetainedWt = path.join(promotedKept.retainedProjectDir!, '.cindy-worktrees', 'wt-legacy-keep');
    const relocatedLegacy = await readRecycleRecord(legacyRetainedWt, 'legacy-kept-session');
    expect(relocatedLegacy?.phase).toBe('pending');
    expect(relocatedLegacy?.reason).toBe('keep-sentinel');
    expect(relocatedLegacy?.directoryIdentity).toBe('999:999:1');

    const dormantRetainedWt = path.join(promotedKept.retainedProjectDir!, '.cindy-worktrees', 'wt-dormant');
    const relocatedDormant = await readRecycleRecord(dormantRetainedWt, 'dormant-session');
    expect(relocatedDormant?.phase).toBe('pending');
    expect(relocatedDormant?.meta.pendingCommit).toBe('a'.repeat(40));

    const corruptWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-corrupt');
    await fs.mkdir(corruptWorkspace, { recursive: true });
    await fs.writeFile(path.join(corruptWorkspace, 'README.md'), 'corrupt');
    const corruptWt = path.join(corruptWorkspace, '.cindy-worktrees', 'wt-corrupt');
    const corruptId = worktreeResourceId(await physicalWorktreeKey(corruptWt));
    await fs.mkdir(recycleJournalRoot(), { recursive: true });
    await fs.writeFile(path.join(recycleJournalRoot(), `${corruptId}.json`), '{invalid-json');

    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-corrupt',
        displayName: 'CorruptBot',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
        sessionWorktreePaths: [corruptWt],
      }),
    ).rejects.toBeInstanceOf(InvalidRecycleRecordError);
    expect(await fs.readFile(path.join(corruptWorkspace, 'README.md'), 'utf8')).toBe('corrupt');
    await expect(fs.lstat(path.join(projectsRoot, 'CorruptBot'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const raceWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-race');
    await fs.mkdir(raceWorkspace, { recursive: true });
    await fs.writeFile(path.join(raceWorkspace, 'README.md'), 'source-data');
    const raceWt = path.join(raceWorkspace, '.cindy-worktrees', 'wt-race');
    await fs.mkdir(raceWt, { recursive: true });
    const raceTarget = path.join(projectsRoot, 'RaceBot');

    let assertCount = 0;
    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-race',
        displayName: 'RaceBot',
        assertCurrent: () => {
          assertCount += 1;
          if (assertCount === 3) {
            fsSync.mkdirSync(raceTarget, { recursive: true });
            fsSync.writeFileSync(path.join(raceTarget, 'README.md'), 'existing-project');
          }
        },
        projectCreationRoot: async () => projectsRoot,
        sessionWorktreePaths: [raceWt],
      }),
    ).rejects.toThrow('RETAINED_PROJECT_DIR_UNAVAILABLE');
    expect(await fs.readFile(path.join(raceTarget, 'README.md'), 'utf8')).toBe('existing-project');
    expect(await fs.readFile(path.join(raceWorkspace, 'README.md'), 'utf8')).toBe('source-data');
    await expect(
      fs.lstat(path.join(path.dirname(raceWorkspace), '.cindy-retained-project')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const obsoleteWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-obsolete-journal');
    const obsoleteSub = path.join(obsoleteWorkspace, 'sub');
    const obsoleteWt = path.join(obsoleteSub, '.cindy-worktrees', 'old-wt');
    await fs.mkdir(obsoleteSub, { recursive: true });
    const obsoleteRecord = await newRecycleRecord({
      sessionId: 'obsolete-journal-session',
      name: 'old-wt',
      baseRepo: obsoleteSub,
      path: obsoleteWt,
      branch: 'cindy/old-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-13T00:00:00.000Z',
    });
    await writeRecycleRecord({ ...obsoleteRecord, phase: 'removed' });
    await fs.rm(obsoleteSub, { recursive: true, force: true });
    await fs.writeFile(obsoleteSub, 'regular-file-now');
    const promotedObsolete = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-obsolete-journal',
      displayName: 'ObsoleteJournalBot',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });
    expect(await fs.readFile(path.join(promotedObsolete.retainedProjectDir!, 'sub'), 'utf8')).toBe(
      'regular-file-now',
    );

    const leasedWorkspace = teammateWorkspaceDir(ownerRoot, 'bot-leased');
    const leasedWt = path.join(leasedWorkspace, '.cindy-worktrees', 'wt-leased');
    await fs.mkdir(leasedWt, { recursive: true });
    await fs.writeFile(path.join(leasedWorkspace, 'README.md'), 'leased');
    const lease = await acquireWorktreeRuntimeLease('leased-session', leasedWt);
    expect(lease).not.toBeNull();
    onTestFinished(async () => {
      if (lease) await releaseWorktreeRuntimeLease(lease);
    });
    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-leased',
        displayName: 'LeasedBot',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      }),
    ).rejects.toThrow('WORKTREE_BUSY');
    expect(await fs.readFile(path.join(leasedWorkspace, 'README.md'), 'utf8')).toBe('leased');
    await expect(fs.lstat(path.join(projectsRoot, 'LeasedBot'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('repairs managed worktree links inside a nested git submodule whose .git file points into .git/modules', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-submod-wt-')));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    const submodDir = path.join(workspace, 'deps', 'sub');
    const submodWt = path.join(submodDir, '.cindy-worktrees', 'wt-submod');
    const submodAdmin = path.join(workspace, '.git', 'modules', 'deps', 'sub', 'worktrees', 'wt-submod');
    await fs.mkdir(submodAdmin, { recursive: true });
    await fs.mkdir(submodWt, { recursive: true });
    const oldWorkspacePosix = normalizeWorkingDirForStorage(workspace)!;
    await fs.writeFile(path.join(submodDir, '.git'), 'gitdir: ../../.git/modules/deps/sub\n');
    await fs.writeFile(
      path.join(submodAdmin, 'gitdir'),
      `${oldWorkspacePosix}/deps/sub/.cindy-worktrees/wt-submod/.git\n`,
    );
    await fs.writeFile(
      path.join(submodWt, '.git'),
      `gitdir: ${oldWorkspacePosix}/.git/modules/deps/sub/worktrees/wt-submod\n`,
    );

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId: 'bot-1',
      displayName: 'SubmodBot',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
      sessionWorktreePaths: [submodWt],
    });
    const retainedPosix = promoted.retainedProjectDir!;
    expect(
      await fs.readFile(
        path.join(retainedPosix, '.git', 'modules', 'deps', 'sub', 'worktrees', 'wt-submod', 'gitdir'),
        'utf8',
      ),
    ).toBe(`${retainedPosix}/deps/sub/.cindy-worktrees/wt-submod/.git\n`);
    expect(
      await fs.readFile(
        path.join(retainedPosix, 'deps', 'sub', '.cindy-worktrees', 'wt-submod', '.git'),
        'utf8',
      ),
    ).toBe(`gitdir: ${retainedPosix}/.git/modules/deps/sub/worktrees/wt-submod\n`);
  });
});
