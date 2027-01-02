import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  root: '',
  maxFiles: 500_000,
  duringArchive: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('@cindy/device-link', async (original) => ({
  ...(await original<typeof import('@cindy/device-link')>()),
  get TASK_MIGRATION_MAX_FILES() {
    return state.maxFiles;
  },
}));
vi.mock('../../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../../worktree/recoveryArchiveTask');
  return {
    runRecoveryArchiveTask: async (...args: Parameters<typeof executeRecoveryArchiveTask>) => {
      if (args[0].operation !== 'create') return executeRecoveryArchiveTask(...args);
      const packing = executeRecoveryArchiveTask(...args);
      await state.duringArchive?.();
      return packing;
    },
  };
});
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));
vi.mock('../../worktree/gitExec', async (original) => {
  const actual = await original<typeof import('../../worktree/gitExec')>();
  return {
    ...actual,
    gitExec: (args: string[], cwd: string, options?: import('../../worktree/gitExec').GitExecOpts) =>
      actual.gitExec(args, cwd, {
        ...options,
        extraEnv: {
          ...options?.extraEnv,
          GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'),
          GIT_CONFIG_NOSYSTEM: '1',
        },
      }),
  };
});
import { estimateProject, packProject, type ProjectLoad } from '../packProject';
import { restoreWorkspace } from '../workspace';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'), GIT_CONFIG_NOSYSTEM: '1' },
    })
  ).stdout.trim();
const everything: ProjectLoad = { changesOnly: false, history: true };

describe('packing as much of a project as can go along', () => {
  let source: string;
  let target: string;
  let artifacts: string;
  const less = vi.fn();
  const ports = { assertCurrent() {}, packingLess: less };
  const write = async (name: string, content = name) => {
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), content);
  };
  const pack = (load: Partial<ProjectLoad> = {}, root = source) =>
    packProject(root, artifacts, randomUUID(), { ...everything, ...load }, ports);
  const restore = async (packed: Awaited<ReturnType<typeof pack>>) => {
    await restoreWorkspace(packed.snapshot, artifacts, target);
    return (await fs.readdir(target)).sort();
  };
  const commit = async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'add', '-A');
    await git(source, 'commit', '-m', 'first');
    return git(source, 'rev-parse', 'HEAD');
  };

  beforeEach(async () => {
    state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pack-project-')));
    [source, target, artifacts] = ['source', 'target', 'artifacts'].map((name) => path.join(state.root, name));
    await Promise.all([source, target, artifacts].map((dir) => fs.mkdir(dir)));
    state.maxFiles = 500_000;
    state.duringArchive = undefined;
    less.mockClear();
  });
  afterEach(async () => {
    await fs.chmod(path.join(source, 'locked'), 0o700).catch(() => undefined);
    await fs.rm(state.root, { recursive: true, force: true });
  });

  it('packs a healthy repository completely and reports nothing left', async () => {
    await write('draft');
    const head = await commit();
    const packed = await pack();
    expect(packed.left).toBeUndefined();
    expect(packed.skipped).toEqual([]);
    expect(await restore(packed)).toEqual(['.git', 'draft']);
    expect(await git(target, 'rev-parse', 'HEAD')).toBe(head);
    expect(less).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'leaves behind only what it is not allowed to read',
    async () => {
      await write('draft');
      await write('secret');
      await write('locked/inside');
      await fs.chmod(path.join(source, 'secret'), 0);
      await fs.chmod(path.join(source, 'locked'), 0);
      const packed = await pack();
      expect(packed.left).toBeUndefined();
      expect(packed.skipped.map((entry) => entry.path).sort()).toEqual(['locked', 'secret']);
      expect(new Set(packed.skipped.map((entry) => entry.code))).toEqual(new Set(['MIGRATION_FILE_UNREADABLE']));
      expect(await restore(packed)).toEqual(['draft']);
    },
  );

  it('drops dependencies and ignored folders first when a project is too large', async () => {
    state.maxFiles = 5;
    await write('draft');
    await write('.gitignore', 'out/\n');
    await write('out/app.js');
    for (let index = 0; index < 8; index++) await write(`web/node_modules/pkg/${index}.js`);
    await git(source, 'init', '-b', 'main');
    await git(source, 'add', 'draft', '.gitignore');
    await git(source, 'commit', '-m', 'first');
    expect(await estimateProject(source, () => undefined)).toMatchObject({ leaves: 'rebuildable' });
    const packed = await pack();
    expect(packed.left).toEqual({
      folder: source,
      files: 'rebuildable',
      rebuildable: { total: 2, folders: ['out', 'web/node_modules'] },
    });
    expect(await restore(packed)).toEqual(['.git', '.gitignore', 'draft', 'web']);
    expect(await fs.readdir(path.join(target, 'web'))).toEqual([]);
    expect(await git(target, 'log', '--format=%s')).toBe('first');
  });

  it('sends where to get the repository when even its own files are too many', async () => {
    state.maxFiles = 2;
    for (const name of ['a', 'b', 'c', 'd']) await write(name);
    const head = await commit();
    await git(source, 'remote', 'add', 'origin', 'https://user:token@git.example.test/app.git');
    expect(await estimateProject(source, () => undefined)).toEqual({ fileCount: 0, bytes: 0, leaves: 'files' });
    const packed = await pack();
    expect(packed.left).toEqual({
      folder: source,
      files: 'all',
      repository: { url: 'https://git.example.test/app.git', branch: 'main', commit: head, unpushed: 1 },
    });
    expect(await restore(packed)).toEqual([]);
  });

  it.each(['subfolder', 'broken'] as const)('keeps the files when the history cannot go along (%s)', async (kind) => {
    await write('app/draft');
    const head = await commit();
    if (kind === 'broken') await fs.writeFile(path.join(source, '.git', 'index'), 'broken\n');
    const packed = await pack({}, kind === 'subfolder' ? path.join(source, 'app') : source);
    expect(packed.left?.files).toBeUndefined();
    expect(packed.left?.repository).toMatchObject({
      branch: 'main', commit: head, ...(kind === 'subfolder' ? { folder: 'app' } : {}),
    });
    expect(packed.snapshot.git).toBeUndefined();
    expect(packed.skipped).toEqual([]);
    expect(await restore(packed)).toEqual([kind === 'subfolder' ? 'draft' : 'app']);
  });

  it('asks for another try while files change, then leaves only those behind', async () => {
    await write('draft');
    await write('server.log', '0');
    let line = 0;
    let writing = true;
    const writer = (async () => {
      while (writing) {
        await fs.appendFile(path.join(source, 'server.log'), `${++line}\n`);
        await fs.writeFile(path.join(source, `new-${line % 3}.tmp`), String(line));
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    try {
      await expect(pack()).rejects.toThrow('MIGRATION_WORKSPACE_CHANGED');
      const packed = await pack({ leaveChanging: true });
      expect(packed.left).toBeUndefined();
      expect(packed.skipped).toContainEqual({ path: 'server.log', code: 'MIGRATION_FILE_CHANGED' });
      expect(await restore(packed)).toContain('draft');
    } finally {
      writing = false;
      await writer;
    }
  });

  it('moves on without a folder that no longer exists', async () => {
    const gone = path.join(state.root, 'gone');
    expect(await estimateProject(gone, () => undefined)).toEqual({ fileCount: 0, bytes: 0, leaves: 'files' });
    const packed = await pack({}, gone);
    expect(packed.left).toEqual({ folder: gone, files: 'all' });
    expect(await restore(packed)).toEqual([]);
  });

  it('never packs less because the move was cancelled', async () => {
    await write('draft');
    await fs.mkdir(path.join(source, '.git'));
    const cancelled = vi.fn(() => {
      throw new Error('MIGRATION_CANCELLED');
    });
    await expect(
      packProject(source, artifacts, randomUUID(), everything, { assertCurrent: cancelled, packingLess: less }),
    ).rejects.toThrow('MIGRATION_CANCELLED');
    expect(less).not.toHaveBeenCalled();
  });
});
