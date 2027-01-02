import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths.js';
import { teammateWorkspaceDir } from '../botProjectMemory.js';
import {
  detachTeammateModelFromProjectAutomations,
  promoteBotWorkspaceToProject,
  resolveBotDeletionOptions,
} from '../botDeleteProjectCore.js';
import { repairMovedRepoWorktreeLinks } from '../botDeleteWorktreeRepairCore.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { commitVolatileAppSession } from '../../appSessionState.js';
import { newRecycleRecord, writeRecycleRecord } from '../../worktree/recycleJournal.js';
import { acquireWorktreeRuntimeLease, releaseWorktreeRuntimeLease } from '../../worktree/runtimeLeases.js';

async function openFilePrototype(dir: string) {
  const handle = await fs.open(path.join(dir, 'handle'), 'w');
  await handle.close();
  await fs.rm(path.join(dir, 'handle'));
  return Object.getPrototypeOf(handle) as typeof handle;
}

async function powerFailure(home: string, projects: string) {
  const { cp, readdir, rename, rm, stat, truncate } = fs;
  const saved = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-disk-'));
  const prototype = await openFilePrototype(saved);
  const { sync } = prototype;
  const flushedFiles = new Set<bigint>(), flushedEntries = new Map<bigint, Map<bigint, string>>();
  const inode = async (file: string) => (await stat(file, { bigint: true })).ino;
  const children = async (dir: string) => Promise.all((await readdir(dir)).map(async name => {
    const file = path.join(dir, name), info = await stat(file, { bigint: true });
    return { file, ino: info.ino, directory: info.isDirectory() };
  }));
  const saveHome = async () => {
    await rm(saved, { recursive: true, force: true });
    await cp(home, saved, { recursive: true });
  };
  const saveEntries = async (dir: string, ino: bigint): Promise<void> => {
    const items = await children(dir);
    if (await inode(dir) === ino) flushedEntries.set(ino, new Map(items.map(item => [item.ino, path.basename(item.file)])));
    else for (const item of items) if (item.directory) await saveEntries(item.file, ino);
  };
  await saveHome();
  const flushed = vi.spyOn(prototype, 'sync').mockImplementation(async function (this: typeof prototype) {
    await sync.call(this);
    const info = await this.stat({ bigint: true });
    if (info.isFile()) flushedFiles.add(info.ino);
    else if (info.ino === await inode(home)) await saveHome();
    else await saveEntries(projects, info.ino);
  });
  onTestFinished(async () => { flushed.mockRestore(); await rm(saved, { recursive: true, force: true }); });
  const journaled = process.platform === 'win32';
  const drop = async (dir: string): Promise<void> => {
    const kept = flushedEntries.get(await inode(dir));
    for (const { file, ino, directory } of await children(dir)) {
      const name = journaled ? path.basename(file) : kept?.get(ino);
      if (!name) await rm(file, { recursive: true });
      else {
        const flushedFile = path.join(dir, name);
        if (flushedFile !== file) await rename(file, flushedFile);
        if (directory) await drop(flushedFile);
        else if (!flushedFiles.has(ino)) await truncate(flushedFile);
      }
    }
  };
  return { async loseUnflushed(homeDrive: 'loses' | 'keeps') {
    if (!journaled && homeDrive === 'loses') {
      await rm(home, { recursive: true });
      await cp(saved, home, { recursive: true });
    }
    await drop(projects);
  } };
}

async function anotherDrive(mode: 'another drive' | 'same drive' = 'another drive') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-drive-'));
  const ownerRoot = path.join(root, 'owners', 'owner-1');
  const projects = path.join(root, 'Projects');
  const target = path.join(projects, 'Aria');
  const workspaceOf = (botId: string) => teammateWorkspaceDir(ownerRoot, botId);
  const add = async (botId: string, text: string) => {
    await fs.mkdir(workspaceOf(botId), { recursive: true });
    await fs.writeFile(path.join(workspaceOf(botId), 'notes.txt'), text);
  };
  await add('bot-1', 'first');
  const workspace = workspaceOf('bot-1');
  const { rename, cp, rm } = fs;
  type Step = 'copy' | 'step aside' | 'install' | 'remove originals' | 'clear the mark';
  const power: { cutAt: Step | null; lost: boolean; copied?: () => Promise<void> } = { cutAt: null, lost: false };
  const reach = (step: Step | null) => {
    if (step && step === power.cutAt) { power.cutAt = null; power.lost = true; }
    if (power.lost) throw new Error('power lost');
  };
  const mocks = [
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      const crossing = path.basename(String(from)) === 'workspace' && path.dirname(String(to)) === projects;
      if (crossing && mode === 'another drive') throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      reach(crossing ? null : path.dirname(String(to)) === projects ? 'install' : 'step aside');
      return rename(from, to);
    }),
    vi.spyOn(fs, 'cp').mockImplementation(async (from, to, options) => {
      if (power.cutAt === 'copy') {
        await fs.mkdir(String(to), { recursive: true });
        await fs.writeFile(path.join(String(to), 'half.txt'), 'partial');
      }
      reach('copy');
      await cp(from, to, options);
      await power.copied?.();
    }),
    vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      reach(path.dirname(String(file)) === path.dirname(workspace) ? 'remove originals' : null);
      await rm(file, options);
      if (path.basename(String(file)).startsWith('.cindy-moved-')) reach('clear the mark');
    }),
  ];
  onTestFinished(async () => {
    for (const mock of mocks) mock.mockRestore();
    await rm(root, { recursive: true, force: true });
  });
  const promote = (botId = 'bot-1') => promoteBotWorkspaceToProject({
    ownerRoot, botId, displayName: 'Aria', assertCurrent: () => {}, projectCreationRoot: async () => projects,
  });
  const files = async (dir: string) => Object.fromEntries(await Promise.all((await fs.readdir(dir)).sort()
    .map(async name => [name, await fs.readFile(path.join(dir, name), 'utf8')])));
  const occupy = async (dir = target) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'mine.txt'), 'someone else');
  };
  return { projects, target, workspace, original: `${workspace}.cindy-moved`, power, add, promote, files, occupy,
    receipt: path.join(path.dirname(workspace), '.cindy-retained-project'), moved: { oldProjectDir: workspace, retainedProjectDir: normalizeWorkingDirForStorage(target) } };
}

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

  it.each(['copy', 'step aside', 'install', 'remove originals'] as const)('finishes a move to another drive after losing power at: %s', async (step) => {
    const f = await anotherDrive();
    f.power.cutAt = step;
    await expect(f.promote()).rejects.toThrow('power lost');
    f.power.lost = false;
    const inPlace = step === 'copy' || step === 'step aside';
    expect(await f.files(inPlace ? f.workspace : f.original)).toEqual({ 'notes.txt': 'first' });
    if (inPlace) await fs.writeFile(path.join(f.workspace, 'later.txt'), 'second');

    await expect(f.promote()).resolves.toEqual(f.moved);
    await expect(f.promote()).resolves.toEqual(f.moved);
    expect(await fs.readdir(f.projects)).toEqual(['Aria']);
    expect(await f.files(f.target)).toEqual({ ...(inPlace ? { 'later.txt': 'second' } : {}), 'notes.txt': 'first' });
    expect(await fs.readdir(path.dirname(f.workspace))).toEqual(['.cindy-retained-project']);
  });

  it.each([
    ['install', 'loses'], ['install', 'keeps'],
    ['remove originals', 'loses'], ['remove originals', 'keeps'],
    ['clear the mark', 'loses'], ['clear the mark', 'keeps'],
  ] as const)('keeps every file when a power loss at %s drops unflushed project changes and the home drive %s its own', async (step, homeDrive) => {
    const f = await anotherDrive();
    await fs.mkdir(path.join(f.workspace, 'docs'));
    await fs.writeFile(path.join(f.workspace, 'docs', 'readonly.txt'), 'locked', { mode: 0o444 });
    const drives = await powerFailure(path.dirname(f.workspace), f.projects);
    f.power.cutAt = step;
    await expect(f.promote()).rejects.toThrow('power lost');
    f.power.lost = false;
    await drives.loseUnflushed(homeDrive);

    await expect(f.promote()).resolves.toEqual(f.moved);
    expect(await f.files(path.join(f.target, 'docs'))).toEqual({ 'readonly.txt': 'locked' });
    expect(await fs.readFile(path.join(f.target, 'notes.txt'), 'utf8')).toBe('first');
    expect((await fs.readdir(f.target)).sort()).toEqual(['docs', 'notes.txt']);
    expect(await fs.readdir(f.projects)).toEqual(['Aria']);
    expect(await fs.readdir(path.dirname(f.workspace))).toEqual(['.cindy-retained-project']);
  });

  it.each([['ENOTSUP', 'moves'], ['EIO', 'leaves in place']] as const)('when flushing the copy fails with %s, %s the project', async (code, outcome) => {
    const f = await anotherDrive();
    const flush = vi.spyOn(await openFilePrototype(path.dirname(f.projects)), 'sync')
      .mockRejectedValue(Object.assign(new Error('flush failed'), { code }));
    onTestFinished(() => { flush.mockRestore(); });
    if (outcome === 'moves') {
      await expect(f.promote()).resolves.toEqual(f.moved);
      expect(await f.files(f.target)).toEqual({ 'notes.txt': 'first' });
      return;
    }
    await expect(f.promote()).rejects.toMatchObject({ code });
    expect(await f.files(f.workspace)).toEqual({ 'notes.txt': 'first' });
    expect(await fs.readdir(f.projects)).toEqual([]);
    flush.mockRestore();
    await expect(f.promote()).resolves.toEqual(f.moved);
  });

  it.each(['install', 'remove originals'] as const)('never takes an unrelated folder for the moved project after losing power at: %s', async (step) => {
    const f = await anotherDrive();
    f.power.cutAt = step;
    await expect(f.promote()).rejects.toThrow('power lost');
    f.power.lost = false;
    const aside = path.join(f.projects, 'aside');
    if (step === 'remove originals') await fs.rename(f.target, aside);
    await f.occupy();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(f.promote()).rejects.toThrow('RETAINED_PROJECT_DIR_UNAVAILABLE');
      expect(await f.files(f.original)).toEqual({ 'notes.txt': 'first' });
      expect(await f.files(f.target)).toEqual({ 'mine.txt': 'someone else' });
    }

    await fs.rm(f.target, { recursive: true });
    if (step === 'remove originals') await fs.rename(aside, f.target);
    await expect(f.promote()).resolves.toEqual(f.moved);
    expect(await f.files(f.target)).toEqual({ 'notes.txt': 'first' });
    expect(await fs.readdir(f.projects)).toEqual(['Aria']);
  });

  it('leaves both folders alone when the target appears while copying to another drive', async () => {
    const f = await anotherDrive();
    f.power.copied = () => f.occupy();
    await expect(f.promote()).rejects.toThrow('RETAINED_PROJECT_DIR_UNAVAILABLE');
    expect(await f.files(f.workspace)).toEqual({ 'notes.txt': 'first' });
    expect(await f.files(f.target)).toEqual({ 'mine.txt': 'someone else' });
    expect(await fs.readdir(f.projects)).toEqual(['Aria']);
  });

  it('keeps a folder of the user that looks like a half-finished move', async () => {
    const f = await anotherDrive();
    const lookalike = path.join(f.projects, '.Aria.cindy-moving');
    await f.occupy(lookalike);
    await expect(f.promote()).resolves.toEqual(f.moved);
    expect(await f.files(lookalike)).toEqual({ 'mine.txt': 'someone else' });
    expect(await f.files(f.target)).toEqual({ 'notes.txt': 'first' });
  });

  it.each(['same drive', 'another drive'] as const)('gives two companions of the same name their own folders when both move at once on the %s', async (mode) => {
    const f = await anotherDrive(mode);
    await f.add('bot-2', 'second');
    const [first, second] = await Promise.all([f.promote('bot-1'), f.promote('bot-2')]);
    expect(await f.files(first.retainedProjectDir!)).toEqual({ 'notes.txt': 'first' });
    expect(await f.files(second.retainedProjectDir!)).toEqual({ 'notes.txt': 'second' });
    expect((await fs.readdir(f.projects)).sort()).toEqual(['Aria', 'Aria-2']);
  });

  it.each(['occupied', 'half-finished', 'missing'] as const)('refuses an older record that cannot prove where the originals went: target %s', async (state) => {
    const f = await anotherDrive();
    await fs.rename(f.workspace, f.original);
    await fs.mkdir(f.projects);
    if (state === 'occupied') await f.occupy();
    if (state === 'half-finished') await f.occupy(path.join(f.projects, '.Aria.cindy-moving'));
    const before = await fs.readdir(f.projects);
    if (state !== 'missing') await fs.writeFile(f.receipt, f.target);
    await expect(f.promote()).rejects.toThrow('RETAINED_PROJECT_DIR_UNAVAILABLE');
    expect(await f.files(f.original)).toEqual({ 'notes.txt': 'first' });
    expect(await fs.readdir(f.projects)).toEqual(before);
  });

  it.each(['copy emptied', 'originals gone', 'project taken away'] as const)('refuses and leaves everything as it is once the moved project cannot be found: %s', async (state) => {
    const f = await anotherDrive();
    if (state !== 'project taken away') {
      f.power.cutAt = 'install';
      await expect(f.promote()).rejects.toThrow('power lost');
      f.power.lost = false;
      const [copy] = await fs.readdir(f.projects);
      if (state === 'copy emptied') for (const name of await fs.readdir(path.join(f.projects, copy!))) await fs.rm(path.join(f.projects, copy!, name));
      if (state === 'originals gone') { await fs.rm(f.original, { recursive: true }); await f.occupy(); }
    } else {
      await f.promote();
      await fs.rename(f.target, path.join(f.projects, 'elsewhere'));
    }
    const before = await fs.readdir(f.projects), home = await fs.readdir(path.dirname(f.workspace));
    await expect(f.promote()).rejects.toThrow('RETAINED_PROJECT_DIR_UNAVAILABLE');
    expect(await fs.readdir(f.projects)).toEqual(before);
    expect(await fs.readdir(path.dirname(f.workspace))).toEqual(home);
  });

  it.each(['', 'Projects/Aria', '{', '{"target":"/Projects/Aria"}', '{"target":"/Projects/Aria","copyId":"../../Aria"}'])('refuses an unreadable record and touches nothing: %j', async (record) => {
    const f = await anotherDrive();
    await fs.writeFile(f.receipt, record);
    await expect(f.promote()).rejects.toThrow('INVALID_RETAINED_PROJECT_DIR');
    expect(await f.files(f.workspace)).toEqual({ 'notes.txt': 'first' });
  });

  it.each([false, true])('keeps the finished copy and the originals when the workspace reappeared: target occupied %s', async (occupied) => {
    const f = await anotherDrive();
    f.power.cutAt = 'install';
    await expect(f.promote()).rejects.toThrow('power lost');
    f.power.lost = false;
    await fs.mkdir(f.workspace);
    if (occupied) await f.occupy();
    const before = await fs.readdir(f.projects);
    await expect(f.promote()).rejects.toThrow('RETAINED_PROJECT_DIR_UNAVAILABLE');
    expect(await f.files(f.original)).toEqual({ 'notes.txt': 'first' });
    expect(await fs.readdir(f.projects)).toEqual(before);
    if (occupied) expect(await f.files(f.target)).toEqual({ 'mine.txt': 'someone else' });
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

  it('refuses workspace promotion while a live worktree runtime lease or active recycle record exists under the workspace', async () => {
    const prevUserData = getUserDataDir();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-promote-guards-'));
    const profileDir = path.join(root, 'profile');
    const ownerRoot = path.join(profileDir, 'owners', 'owner-1');
    const projects = path.join(root, 'Projects');
    const workspace = teammateWorkspaceDir(ownerRoot, 'bot-guarded');
    const wtDir = path.join(workspace, '.cindy-worktrees', 'wt-live');
    await fs.mkdir(wtDir, { recursive: true });
    await fs.writeFile(path.join(workspace, 'notes.txt'), 'keep');
    configureUserDataDir(profileDir);
    commitVolatileAppSession('cloud', 'owner-1', true);
    const lease = await acquireWorktreeRuntimeLease('sess-live', wtDir);
    expect(lease).not.toBeNull();
    onTestFinished(async () => {
      if (lease) await releaseWorktreeRuntimeLease(lease).catch(() => undefined);
      configureUserDataDir(prevUserData);
      await fs.rm(root, { recursive: true, force: true });
    });

    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-guarded',
        displayName: 'Guarded',
        assertCurrent: () => {},
        projectCreationRoot: async () => projects,
      }),
    ).rejects.toThrow('WORKTREE_BUSY');
    expect(await fs.readFile(path.join(workspace, 'notes.txt'), 'utf8')).toBe('keep');

    await releaseWorktreeRuntimeLease(lease!);
    const activeRecord = await newRecycleRecord({
      sessionId: 'sess-recycling',
      name: 'wt-live',
      path: wtDir,
      baseRepo: workspace,
      branch: 'cindy/wt-live',
      sourceBranch: 'main',
      createdAt: '2026-05-26T00:00:00.000Z',
      ownerStamp: { dataOwnerId: 'owner-1' },
    });
    await writeRecycleRecord({ ...activeRecord, phase: 'removing' });

    await expect(
      promoteBotWorkspaceToProject({
        ownerRoot,
        botId: 'bot-guarded',
        displayName: 'Guarded',
        assertCurrent: () => {},
        projectCreationRoot: async () => projects,
      }),
    ).rejects.toThrow('WORKTREE_RECYCLE_IN_PROGRESS');
    expect(await fs.readFile(path.join(workspace, 'notes.txt'), 'utf8')).toBe('keep');
  });

  it('refuses symlink and external gitdir targets during moved worktree link repair', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-repair-boundary-'));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const oldRepo = path.join(root, 'old-repo');
    const newRepo = path.join(root, 'new-repo');
    const externalDir = path.join(root, 'external');
    await fs.mkdir(path.join(newRepo, '.git', 'worktrees', 'escape'), { recursive: true });
    await fs.mkdir(path.join(newRepo, '.cindy-worktrees'), { recursive: true });
    await fs.mkdir(externalDir, { recursive: true });
    await fs.writeFile(path.join(externalDir, '.git'), `gitdir: ${oldRepo}/.git/worktrees/escape\n`);
    await fs.symlink(
      externalDir,
      path.join(newRepo, '.cindy-worktrees', 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await fs.writeFile(
      path.join(newRepo, '.git', 'worktrees', 'escape', 'gitdir'),
      `${oldRepo}/.cindy-worktrees/escape/.git\n`,
    );

    const repaired = await repairMovedRepoWorktreeLinks(newRepo, [oldRepo], () => {});
    expect(repaired).toBe(0);
    expect(await fs.readFile(path.join(externalDir, '.git'), 'utf8')).toBe(
      `gitdir: ${oldRepo}/.git/worktrees/escape\n`,
    );
  });
});
