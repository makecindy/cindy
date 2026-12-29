import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import Database from 'better-sqlite3';
import { captureExistingProject } from '../existingProjectCore';
import { compareProjectFiles } from '../projectComparisonCore';
import type { DbClient } from '../../localDb/client/DbClient';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

vi.mock('../../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../../worktree/recoveryArchiveTask');
  return {
    runRecoveryArchiveTask: async (...args: Parameters<typeof executeRecoveryArchiveTask>) => {
      if (args[0].operation === 'create') await state.duringArchive?.();
      return executeRecoveryArchiveTask(...args);
    },
  };
});
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));
const state = vi.hoisted(() => ({
  root: '',
  duringArchive: undefined as (() => Promise<void>) | undefined,
  duringCapture: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../../worktree/gitExec', async (original) => {
  const actual = await original<typeof import('../../worktree/gitExec')>();
  return {
    ...actual,
    gitExec: async (
      args: string[],
      cwd: string,
      options?: import('../../worktree/gitExec').GitExecOpts,
    ) => {
      const result = await actual.gitExec(args, cwd, {
        ...options,
        extraEnv: {
          ...options?.extraEnv,
          GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'),
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
      if (args[0] === 'update-ref' && args[1] !== '-d') await state.duringCapture?.();
      return result;
    },
  };
});
import {
  estimateWorkspace,
  snapshotWorkspace,
  restoreWorkspace,
  validateWorkspaceEntries,
  MigrationPathError,
} from '../workspace';
import { inventoryWorktree } from '../../worktree/recoveryArchiveIO';
import {
  captureWorktreeContent,
  WorktreeChangedDuringSnapshotError,
} from '../../worktree/contentSnapshot';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: path.join(state.root, 'git-global'),
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
  ).stdout;
describe('cross-machine project snapshots', () => {
  let source: string, target: string, artifacts: string;
  beforeEach(async () => {
    state.root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-migration-test-')),
    );
    source = path.join(state.root, 'source');
    target = path.join(state.root, 'target');
    artifacts = path.join(state.root, 'artifacts');
    await Promise.all([source, target, artifacts].map((p) => fs.mkdir(p)));
  });
  afterEach(async () => {
    state.duringArchive = undefined;
    state.duringCapture = undefined;
    await fs.rm(state.root, { recursive: true, force: true });
  });

  it('extracts an explicit project snapshot through the pinned destination', async () => {
    const db = new Database(path.join(state.root, 'recent.db'));
    try {
      db.exec('CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
      db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(target);
      const client: Pick<DbClient, 'withMemberDatabase'> = { withMemberDatabase: read => read(db) };
      const selection = captureExistingProject({ db: client, assertCurrent() {} }, target);
      const child = path.join(target, 'task');
      selection.create(child);
      await fs.writeFile(path.join(target, 'draft'), 'project');
      await fs.writeFile(path.join(source, 'draft'), 'from source');
      const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
      await selection.restore(child, dir => restoreWorkspace(snapshot, artifacts, dir));
      expect(await fs.readFile(path.join(child, 'draft'), 'utf8')).toBe('from source');
      expect(await fs.readFile(path.join(target, 'draft'), 'utf8')).toBe('project');
    } finally {
      db.close();
    }
  });

  it('previews repeated copies against a partially migrated repository without changing either project', async () => {
    await git(source, 'init', '-b', 'main');
    await fs.writeFile(path.join(source, '.gitignore'), '.env\n');
    await fs.writeFile(path.join(source, 'app'), 'base');
    await git(source, 'add', '.');
    await git(source, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'fixture');
    await fs.writeFile(path.join(source, '.env'), 'EXAMPLE=sample');
    await fs.writeFile(path.join(source, 'app'), 'draft');
    const before = await inventoryWorktree(source);
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    const compare = async () => compareProjectFiles(snapshot, await inventoryWorktree(target));
    const names = ['.env', '.gitignore', 'app'];
    expect(await compare()).toEqual({ missing: names, identical: [], conflicts: [], targetOnly: [], skipped: [] });
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await compare()).toEqual({ missing: [], identical: names, conflicts: [], targetOnly: [], skipped: [] });
    await fs.unlink(path.join(target, '.env'));
    await fs.writeFile(path.join(target, 'app'), 'other');
    await fs.writeFile(path.join(target, 'notes'), 'keep');
    const local = await inventoryWorktree(target);
    expect(await compare()).toEqual({
      missing: ['.env'], identical: ['.gitignore'], conflicts: ['app'], targetOnly: ['notes'], skipped: [],
    });
    expect(await inventoryWorktree(target)).toEqual(local);
    expect(await inventoryWorktree(source)).toEqual(before);
  }, 30_000);

  it('blocks aliases and a linked parent on a partially copied project', async () => {
    await fs.mkdir(path.join(source, 'src'));
    await fs.writeFile(path.join(source, 'src', 'app'), 'source');
    await fs.writeFile(path.join(source, 'readme'), 'source');
    const outside = path.join(state.root, 'outside');
    await fs.mkdir(outside);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const linkTarget = linkType === 'junction' ? outside : '../outside';
    await fs.symlink(linkTarget, path.join(source, 'external'), linkType);
    await fs.symlink(linkTarget, path.join(target, 'src'), linkType);
    await fs.writeFile(path.join(target, 'README'), 'target');
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    const diff = compareProjectFiles(snapshot, await inventoryWorktree(target));
    expect(diff.missing).toEqual([]);
    expect(diff.conflicts).toEqual(['readme', 'src', 'src/app']);
    expect(diff.skipped).toEqual([{ path: 'external', code: 'MIGRATION_EXTERNAL_LINK' }]);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('restores a branch with only an empty initial commit', async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'first');
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await git(target, 'rev-parse', 'HEAD')).toBe(await git(source, 'rev-parse', 'HEAD'));
    expect(await git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main\n');
    expect(await git(target, 'status', '--porcelain')).toBe('');
    expect(await git(source, 'for-each-ref', 'refs/cindy/migration')).toBe('');
  });

  it.each(['empty', 'untracked', 'committed'])('copies a newly initialized repository (%s)', async kind => {
    await git(source, 'init', '-b', 'feature/start');
    if (kind !== 'empty') await fs.writeFile(path.join(source, 'draft'), 'first draft');
    if (kind === 'committed') {
      await git(source, 'add', 'draft');
      await git(source, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'first');
    }
    const before = await inventoryWorktree(source);
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await inventoryWorktree(target)).toEqual(before);
    expect(await inventoryWorktree(source)).toEqual(before);
    expect(await git(source, 'for-each-ref', 'refs/cindy/migration')).toBe('');
    if (kind !== 'empty') expect(await fs.readFile(path.join(target, 'draft'), 'utf8')).toBe('first draft');
    expect(await git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/feature/start\n');
    if (kind === 'committed') {
      expect(await git(target, 'rev-parse', 'HEAD')).toBe(await git(source, 'rev-parse', 'HEAD'));
    } else {
      expect(await fs.readdir(artifacts)).not.toContain('repository.bundle');
      for (const dir of [source, target]) {
        expect(await git(dir, 'for-each-ref')).toBe('');
        expect(await git(dir, 'ls-files')).toBe('');
        expect(await git(dir, 'status', '--porcelain')).toBe(kind === 'empty' ? '' : '?? draft\n');
      }
    }
  });

  it.each(['staged', 'missing object', 'invalid ref', 'broken HEAD', 'broken index'] as const)(
    'rejects a newly initialized repository with %s',
    async kind => {
      await git(source, 'init', '-b', 'main');
      await fs.writeFile(path.join(source, 'draft'), 'first draft');
      const dotGit = path.join(source, '.git');
      if (kind === 'staged') await git(source, 'add', 'draft');
      if (kind === 'missing object') await fs.writeFile(path.join(dotGit, 'refs/heads/main'), 'd'.repeat(40) + '\n');
      if (kind === 'invalid ref') await fs.writeFile(path.join(dotGit, 'refs/heads/main'), 'broken\n');
      if (kind === 'broken HEAD') await fs.writeFile(path.join(dotGit, 'HEAD'), 'broken\n');
      if (kind === 'broken index') await fs.writeFile(path.join(dotGit, 'index'), 'broken\n');
      await expect(snapshotWorkspace(source, artifacts, randomUUID())).rejects.toThrow();
      expect(await fs.readFile(path.join(source, 'draft'), 'utf8')).toBe('first draft');
      if (kind === 'staged') expect(await git(source, 'show', ':draft')).toBe('first draft');
    },
  );

  it.each(['stage', 'commit', 'switch'])('rejects a newly initialized repository changed during packing (%s)', async kind => {
    await git(source, 'init', '-b', 'main');
    await fs.writeFile(path.join(source, 'draft'), 'first draft');
    state.duringArchive = async () => {
      if (kind === 'stage') await git(source, 'add', 'draft');
      if (kind === 'commit') await git(source, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'first');
      if (kind === 'switch') await git(source, 'symbolic-ref', 'HEAD', 'refs/heads/next');
    };
    await expect(snapshotWorkspace(source, artifacts, randomUUID())).rejects.toThrow('MIGRATION_WORKSPACE_CHANGED');
  });

  it('rejects a newly initialized repository that disappears during packing', async () => {
    await git(source, 'init', '-b', 'main');
    state.duringArchive = () => fs.rename(path.join(source, '.git'), path.join(state.root, 'saved-git'));
    await expect(snapshotWorkspace(source, artifacts, randomUUID())).rejects.toThrow();
  });

  it.each(['refs/tags/other', 'refs/heads/bad..branch'])(
    'rejects a newly initialized repository with an invalid destination branch (%s) before extracting',
    async unbornHeadRef => {
      await fs.writeFile(path.join(source, 'draft'), 'first draft');
      const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
      await expect(restoreWorkspace({ ...snapshot, unbornHeadRef }, artifacts, target)).rejects.toThrow();
      expect(await fs.readdir(target)).toEqual([]);
    },
  );

  it('copies ordinary directory bytes without consuming the shared source', async () => {
    await fs.mkdir(path.join(source, 'ignored'));
    await fs.writeFile(path.join(source, 'ignored', 'local.env'), 'not tracked\n');
    await fs.writeFile(path.join(source, 'draft'), 'uncommitted\n');
    const before = await inventoryWorktree(source);
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await inventoryWorktree(target)).toEqual(before);
    expect(await inventoryWorktree(source)).toEqual(before);
    await fs.writeFile(path.join(target, 'draft'), 'new machine edit');
    expect(await fs.readFile(path.join(source, 'draft'), 'utf8')).toBe('uncommitted\n');
  });
  it('copies link chains, dangling links and modes, leaving external links behind', async () => {
    await fs.mkdir(path.join(source, 'Fw', 'Versions', 'A', 'Headers'), { recursive: true });
    await fs.writeFile(path.join(source, 'Fw', 'Versions', 'A', 'Headers', 'x.h'), 'x');
    await fs.symlink('A', path.join(source, 'Fw', 'Versions', 'Current'), 'dir');
    await fs.symlink('Versions/Current/Headers', path.join(source, 'Fw', 'Headers'), 'dir');
    await fs.mkdir(path.join(source, 'Pods'));
    await fs.symlink('../build/generated/gen.h', path.join(source, 'Pods', 'gen.h'));
    await fs.symlink('Fw/Versions', path.join(source, 'alias'), 'dir');
    await fs.symlink('alias/Current/Headers/x.h', path.join(source, 'via'));
    await fs.mkdir(path.join(source, 'shared'));
    await fs.writeFile(path.join(source, 'shared', 'open'), 'x');
    await fs.chmod(path.join(source, 'shared'), 0o777);
    await fs.chmod(path.join(source, 'shared', 'open'), 0o666);
    await fs.symlink('../outside', path.join(source, 'out'));
    const before = await inventoryWorktree(source);

    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    expect(snapshot.skipped).toEqual([{ path: 'out', code: 'MIGRATION_EXTERNAL_LINK' }]);
    await restoreWorkspace(snapshot, artifacts, target);

    const expected = { ...before };
    delete expected.out;
    expect({ ...(await inventoryWorktree(target)) }).toEqual(expected);
    expect(await fs.readFile(path.join(target, 'Fw', 'Headers', 'x.h'), 'utf8')).toBe('x');
    expect(await fs.readFile(path.join(target, 'via'), 'utf8')).toBe('x');
    expect(await fs.readlink(path.join(target, 'Pods', 'gen.h'))).toBe('../build/generated/gen.h');
  });
  // symlink-platform-skip: Windows cannot create a FIFO or a directory name ending in a space.
  it.skipIf(process.platform === 'win32')(
    'leaves special files and unportable names behind and reports them',
    async () => {
      await fs.writeFile(path.join(source, 'kept'), 'x');
      await fs.mkdir(path.join(source, 'trailing '));
      await fs.writeFile(path.join(source, 'trailing ', 'inner'), 'x');
      await fs.symlink('trailing /inner', path.join(source, 'into-skipped'));
      await exec('mkfifo', [path.join(source, 'pipe')]);

      const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
      expect([...snapshot.skipped].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: 'pipe', code: 'MIGRATION_UNSUPPORTED_ENTRY' },
        { path: 'trailing ', code: 'MIGRATION_NONPORTABLE_PATH' },
      ]);
      await restoreWorkspace(snapshot, artifacts, target);
      expect((await fs.readdir(target)).sort()).toEqual(['into-skipped', 'kept']);
    },
  );
  it('restores linked worktrees with HEAD, staged changes, unstaged changes and ignored files intact', async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Migration test');
    await git(source, 'config', 'user.email', 'migration@localhost');
    await fs.writeFile(path.join(source, 'tracked'), 'base\n');
    await fs.writeFile(path.join(source, '.gitignore'), 'ignored\n');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'fixture');
    const linked = path.join(state.root, 'fork');
    await git(source, 'worktree', 'add', '-b', 'fork', linked);
    await fs.writeFile(path.join(linked, 'tracked'), 'staged\n');
    await git(linked, 'add', 'tracked');
    await fs.writeFile(path.join(linked, 'tracked'), 'unstaged\n');
    await fs.writeFile(path.join(linked, 'ignored'), 'local file\n');
    await fs.writeFile(path.join(linked, 'untracked'), 'draft\n');
    const before = await inventoryWorktree(linked);
    const staged = await git(linked, 'diff', '--cached');
    const unstaged = await git(linked, 'diff');
    const head = await git(linked, 'rev-parse', 'HEAD');
    const snapshot = await snapshotWorkspace(linked, artifacts, randomUUID());
    expect(await git(linked, 'for-each-ref', 'refs/cindy/migration')).toBe('');
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await git(target, 'for-each-ref', 'refs/cindy/migration')).toBe('');
    expect(await git(target, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(target, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fork\n');
    expect(await git(target, 'diff', '--cached')).toBe(staged);
    expect(await git(target, 'diff')).toBe(unstaged);
    expect((await fs.stat(path.join(target, '.git'))).isDirectory()).toBe(true);
    expect(await inventoryWorktree(target)).toEqual(before);
    expect(await inventoryWorktree(linked)).toEqual(before);
    expect(await git(linked, 'diff', '--cached')).toBe(staged);
    expect(await fs.readFile(path.join(source, 'tracked'), 'utf8')).toBe('base\n');
  }, 30_000);
  it("leaves other tasks' registered worktrees behind but keeps user files beside them", async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Migration test');
    await git(source, 'config', 'user.email', 'migration@localhost');
    await fs.writeFile(path.join(source, 'draft'), 'mine\n');
    await git(source, 'add', 'draft');
    await git(source, 'commit', '-m', 'fixture');
    await git(
      source,
      'worktree',
      'add',
      '-b',
      'other',
      path.join('.cindy-worktrees', 'other-task'),
    );
    await fs.writeFile(path.join(source, '.cindy-worktrees', 'other-task', 'file'), 'not mine\n');
    await fs.mkdir(path.join(source, '.cindy-worktrees', 'notes'));
    await fs.writeFile(path.join(source, '.cindy-worktrees', 'notes', 'n'), 'mine too\n');
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    expect(Object.keys(snapshot.archive.files).sort()).toEqual([
      '.cindy-worktrees',
      '.cindy-worktrees/notes',
      '.cindy-worktrees/notes/n',
      'draft',
    ]);
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await fs.readFile(path.join(target, '.cindy-worktrees', 'notes', 'n'), 'utf8')).toBe(
      'mine too\n',
    );
    await expect(fs.stat(path.join(target, '.cindy-worktrees', 'other-task'))).rejects.toThrow();
    expect(
      await fs.readFile(path.join(source, '.cindy-worktrees', 'other-task', 'file'), 'utf8'),
    ).toBe('not mine\n');
  });
  it("counts only project content, not other tasks' registered worktrees", async () => {
    await fs.writeFile(path.join(source, 'a'), 'a');
    await fs.mkdir(path.join(source, '.cindy-worktrees', 'notes'), { recursive: true });
    await fs.writeFile(path.join(source, '.cindy-worktrees', 'notes', 'n'), 'xy');
    await fs.mkdir(path.join(source, '.xdt-worktrees', 'stale'), { recursive: true });
    await fs.writeFile(path.join(source, '.xdt-worktrees', 'stale', 'old'), 'zzz');
    await fs.mkdir(path.join(source, '.git'));
    expect(await estimateWorkspace(source, () => {})).toEqual({ fileCount: 3, bytes: 6 });
    await fs.rm(path.join(source, '.git'), { recursive: true });
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Migration test');
    await git(source, 'config', 'user.email', 'migration@localhost');
    await git(source, 'add', 'a');
    await git(source, 'commit', '-m', 'fixture');
    await git(
      source,
      'worktree',
      'add',
      '-b',
      'other',
      path.join('.cindy-worktrees', 'other-task'),
    );
    expect(await estimateWorkspace(source, () => {})).toEqual({ fileCount: 3, bytes: 6 });
    const reused = path.join(source, '.cindy-worktrees', 'other-task');
    await fs.rm(reused, { recursive: true });
    await fs.mkdir(reused);
    await fs.writeFile(path.join(reused, 'r'), 'four');
    expect(await git(source, 'worktree', 'list', '--porcelain')).toContain('prunable');
    expect(await estimateWorkspace(source, () => {})).toEqual({ fileCount: 4, bytes: 10 });
  });
  it('keeps same-named folders of a plain directory', async () => {
    await fs.mkdir(path.join(source, '.cindy-worktrees'));
    await fs.writeFile(path.join(source, '.cindy-worktrees', 'notes'), 'user file\n');
    const before = await inventoryWorktree(source);
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await inventoryWorktree(target)).toEqual(before);
    expect(Object.keys(before)).toContain(path.join('.cindy-worktrees', 'notes'));
  });
  it('refuses to overwrite a destination directory', async () => {
    await fs.writeFile(path.join(source, 'source'), 'copy');
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await fs.writeFile(path.join(target, 'existing'), 'keep');
    await expect(restoreWorkspace(snapshot, artifacts, target)).rejects.toThrow(
      'MIGRATION_TARGET_NOT_EMPTY',
    );
    expect(await fs.readFile(path.join(target, 'existing'), 'utf8')).toBe('keep');
    expect(await fs.readFile(path.join(source, 'source'), 'utf8')).toBe('copy');
  });
  it('tolerates an index rewrite that keeps staged content, but not a staging change', async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Migration test');
    await git(source, 'config', 'user.email', 'migration@localhost');
    await fs.writeFile(path.join(source, 'tracked'), 'base\n');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'fixture');
    const index = path.join(source, '.git', 'index');
    state.duringArchive = async () => {
      const before = await fs.readFile(index);
      const later = new Date(Date.now() + 60_000);
      await fs.utimes(path.join(source, 'tracked'), later, later);
      await git(source, 'status', '--porcelain');
      expect((await fs.readFile(index)).equals(before)).toBe(false);
    };
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await fs.readFile(path.join(target, 'tracked'), 'utf8')).toBe('base\n');

    await fs.rm(artifacts, { recursive: true });
    await fs.writeFile(path.join(source, 'tracked'), 'staged mid-copy\n');
    state.duringArchive = () => git(source, 'add', 'tracked').then(() => undefined);
    await expect(snapshotWorkspace(source, artifacts, randomUUID())).rejects.toThrow(
      'MIGRATION_WORKSPACE_CHANGED',
    );
    expect(await git(source, 'for-each-ref', 'refs/cindy/migration')).toBe('');
  }, 30_000);
  it('applies the same content rule while capturing, and keeps recycling byte-strict', async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Migration test');
    await git(source, 'config', 'user.email', 'migration@localhost');
    await fs.writeFile(path.join(source, 'tracked'), 'base\n');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'fixture');
    let later = Date.now();
    const refreshIndex = async () => {
      later += 60_000;
      await fs.utimes(path.join(source, 'tracked'), new Date(later), new Date(later));
      await git(source, 'status', '--porcelain');
    };

    state.duringCapture = refreshIndex;
    await snapshotWorkspace(source, artifacts, randomUUID());
    await expect(
      captureWorktreeContent(source, 'refs/cindy/worktree-recovery/test'),
    ).rejects.toBeInstanceOf(WorktreeChangedDuringSnapshotError);
    await git(source, 'update-ref', '-d', 'refs/cindy/worktree-recovery/test');

    await fs.rm(artifacts, { recursive: true });
    await fs.writeFile(path.join(source, 'tracked'), 'staged mid-capture\n');
    state.duringCapture = () => git(source, 'add', 'tracked').then(() => undefined);
    await expect(snapshotWorkspace(source, artifacts, randomUUID())).rejects.toThrow(
      'MIGRATION_WORKSPACE_CHANGED',
    );
    expect(await git(source, 'for-each-ref', 'refs/cindy')).toBe('');
  }, 30_000);
  it('releases the source snapshot ref when bundle creation fails', async () => {
    await git(source, 'init', '-b', 'main');
    await git(source, 'config', 'user.name', 'Migration test');
    await git(source, 'config', 'user.email', 'migration@localhost');
    await fs.writeFile(path.join(source, 'tracked'), 'keep');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'fixture');
    await fs.mkdir(path.join(artifacts, 'repository.bundle'));
    await expect(snapshotWorkspace(source, artifacts, randomUUID())).rejects.toThrow();
    expect(await git(source, 'for-each-ref', 'refs/cindy/migration')).toBe('');
    expect(await fs.readFile(path.join(source, 'tracked'), 'utf8')).toBe('keep');
    expect(await git(source, 'status', '--porcelain')).toBe('');
  });
  it('rejects corrupted archives before writing destination files', async () => {
    await fs.writeFile(path.join(source, 'source'), 'copy');
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    const archivePath = path.join(artifacts, snapshot.archive.file);
    const bytes = await fs.readFile(archivePath);
    bytes[0] ^= 1;
    await fs.writeFile(archivePath, bytes);
    await expect(restoreWorkspace(snapshot, artifacts, target)).rejects.toThrow();
    expect(await fs.readdir(target)).toEqual([]);
    expect(await fs.readFile(path.join(source, 'source'), 'utf8')).toBe('copy');
  });
  it('handles empty project directories', async () => {
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await restoreWorkspace(snapshot, artifacts, target);
    expect(await fs.readdir(target)).toEqual([]);
  });
  it('rejects traversal, colliding names and external symlinks', () => {
    const file = { kind: 'file' as const, mode: 0o644, hash: 'a'.repeat(64) };
    for (const name of ['../escape', '/absolute', 'a/.git/config', 'a\\b', 'CON'])
      expect(() => validateWorkspaceEntries({ [name]: file })).toThrow();
    expect(() => validateWorkspaceEntries({ A: file, a: file })).toThrow(
      'MIGRATION_PATH_COLLISION',
    );
    expect(() =>
      validateWorkspaceEntries({ link: { kind: 'link', mode: 0o777, hash: '../outside' } }),
    ).toThrow('MIGRATION_EXTERNAL_LINK');
  });
  it('names the entry that blocks the copy', () => {
    const dir = { kind: 'directory' as const, mode: 0o755, hash: '' };
    const blamed = (files: Parameters<typeof validateWorkspaceEntries>[0]) => {
      try {
        validateWorkspaceEntries(files);
      } catch (error) {
        return error instanceof MigrationPathError ? [error.code, error.relPath] : error;
      }
    };
    expect(blamed({ apps: dir, 'apps/C:': dir })).toEqual([
      'MIGRATION_NONPORTABLE_PATH',
      'apps/C:',
    ]);
    expect(blamed({ A: dir, a: dir })).toEqual(['MIGRATION_PATH_COLLISION', 'a']);
    expect(blamed({ link: { kind: 'link', mode: 0o777, hash: '../outside' } })).toEqual([
      'MIGRATION_EXTERNAL_LINK',
      'link',
    ]);
  });
});
