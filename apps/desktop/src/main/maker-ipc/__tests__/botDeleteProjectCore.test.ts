import { promises as fs } from 'node:fs';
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
});
