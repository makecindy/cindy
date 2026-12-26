import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths.js';
import { teammateWorkspaceDir } from '../botProjectMemory.js';
import { collectBotOwnSkillMounts } from '../botSkillService.js';
import { disposeBotSkillRuntimeCache } from '../botSkillRuntimeCache.js';
import { setBotProjectSkillsDir } from '../botSkillStore.js';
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

  it.each(['rename', 'EXDEV'])('moves an owned workspace with collision numbering and detaches teammate model via %s', async (mode) => {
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

    if (mode === 'EXDEV') {
      const move = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('cross-device'), { code: 'EXDEV' }));
      onTestFinished(() => { move.mockRestore(); });
    }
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

  it.each([
    ['owner changed', { message: 'owner changed' }],
    ['target occupied', { message: 'RETAINED_PROJECT_DIR_UNAVAILABLE' }],
    ['source replaced', { code: 'TRANSIENT_RETRY_ABORTED', sourceChanged: true }],
    ['parent replaced', { code: 'TRANSIENT_RETRY_ABORTED' }],
    ['non-Windows', { code: 'EPERM' }],
  ] as const)('stops the workspace move without overwriting data on %s', async (scenario, expected) => {
    const ownerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-guard-'));
    onTestFinished(() => fs.rm(ownerRoot, { recursive: true, force: true }));
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-1');
    const projects = path.join(ownerRoot, 'projects');
    const target = path.join(projects, 'Aria');
    const original = path.join(ownerRoot, 'original');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'notes.txt'), 'keep');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue(scenario === 'non-Windows' ? 'linux' : 'win32');
    onTestFinished(() => { platform.mockRestore(); });
    let current = true;
    const rename = fs.rename;
    const move = vi.spyOn(fs, 'rename').mockImplementationOnce(async () => {
      if (scenario === 'owner changed') current = false;
      if (scenario === 'target occupied') await fs.mkdir(target);
      if (scenario === 'source replaced' || scenario === 'parent replaced') {
        const replaced = scenario === 'source replaced' ? workspace : projects;
        await rename(replaced, original);
        await fs.mkdir(replaced);
      }
      throw Object.assign(new Error('workspace busy'), { code: 'EPERM' });
    });
    onTestFinished(() => { move.mockRestore(); });

    await expect(promoteBotWorkspaceToProject({
      ownerRoot, botId: 'bot-1', displayName: 'Aria',
      projectCreationRoot: async () => projects,
      assertCurrent: () => {
        if (!current) throw new Error('owner changed');
      },
    })).rejects.toMatchObject(expected);
    expect(move).toHaveBeenCalledOnce();
    expect(await fs.readdir(projects)).toEqual(scenario === 'target occupied' ? ['Aria'] : []);
    const kept = scenario === 'source replaced' ? original : workspace;
    expect(await fs.readFile(path.join(kept, 'notes.txt'), 'utf8')).toBe('keep');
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

  it('releases active companion skill watchers before promoting the workspace', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-watcher-'));
    onTestFinished(async () => {
      await disposeBotSkillRuntimeCache();
      await fs.rm(root, { recursive: true, force: true });
    });
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const botId = 'bot-active-watcher';
    const workspace = teammateWorkspaceDir(ownerRoot, botId);
    const skillDir = path.join(workspace, '.agents', 'skills', 'demo');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: Demo\ndescription: demo\n---\nbody\n');
    setBotProjectSkillsDir(ownerRoot, botId, true);
    onTestFinished(() => setBotProjectSkillsDir(ownerRoot, botId, false));

    const mounts = await collectBotOwnSkillMounts(botId, { userDataDir: ownerRoot });
    expect(mounts.skills.length).toBeGreaterThan(0);

    const promoted = await promoteBotWorkspaceToProject({
      ownerRoot,
      botId,
      displayName: 'WatchedBot',
      assertCurrent: () => {},
      projectCreationRoot: async () => projectsRoot,
    });

    expect(promoted.retainedProjectDir).toBe(normalizeWorkingDirForStorage(path.join(projectsRoot, 'WatchedBot')));
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      await fs.readFile(path.join(promoted.retainedProjectDir!, '.agents', 'skills', 'demo', 'SKILL.md'), 'utf8'),
    ).toContain('Demo');
  });

  it('re-establishes skill watchers on the next load after a failed workspace move', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-recover-'));
    onTestFinished(async () => {
      await disposeBotSkillRuntimeCache();
      await fs.rm(root, { recursive: true, force: true });
    });
    const ownerRoot = path.join(root, 'owners', 'owner-1');
    const projectsRoot = path.join(root, 'Projects');
    const botId = 'bot-recover-watcher';
    const workspace = teammateWorkspaceDir(ownerRoot, botId);
    const skillFile = path.join(workspace, '.agents', 'skills', 'demo', 'SKILL.md');
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.writeFile(skillFile, '---\nname: Demo\ndescription: v1\n---\nbody\n');
    setBotProjectSkillsDir(ownerRoot, botId, true);
    onTestFinished(() => setBotProjectSkillsDir(ownerRoot, botId, false));

    await collectBotOwnSkillMounts(botId, { userDataDir: ownerRoot });
    const blocked = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('locked'), { code: 'EACCES' }));
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      await expect(promoteBotWorkspaceToProject({
        ownerRoot,
        botId,
        displayName: 'RecoverBot',
        assertCurrent: () => {},
        projectCreationRoot: async () => projectsRoot,
      })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      blocked.mockRestore();
      platform.mockRestore();
    }

    const rebuilt = await collectBotOwnSkillMounts(botId, { userDataDir: ownerRoot });
    expect(rebuilt.skills.length).toBeGreaterThan(0);
    await fs.writeFile(skillFile, '---\nname: Demo\ndescription: v2\n---\nbody\n');
    await vi.waitFor(async () => {
      const next = await collectBotOwnSkillMounts(botId, { userDataDir: ownerRoot });
      const catalog = await fs.readFile(path.join(next.pluginRoot, 'catalog.jsonl'), 'utf8');
      expect(catalog).toContain('v2');
    });
  });
});
