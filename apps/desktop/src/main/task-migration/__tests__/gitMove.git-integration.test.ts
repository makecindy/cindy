import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pinDirectory } from '../../utils/pinnedDirectory';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

vi.mock('../../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../../worktree/recoveryArchiveTask');
  return { runRecoveryArchiveTask: executeRecoveryArchiveTask };
});
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));
const state = vi.hoisted(() => ({ root: '' }));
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
import {
  bundlePrerequisites,
  deleteMoveBranch,
  estimateGitMove,
  findMoveRepository,
  portableRemoteUrl,
  remoteIdentity,
  restoreByCloning,
  restoreIntoRepository,
  snapshotGitMove,
  worktreeNameFor,
} from '../gitMove';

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
const URL = 'https://git.example.test/team/app.git';
const write = async (file: string, text: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};
const files = async (root: string) => {
  const out: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (dir === root && entry.name === '.git') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else out[path.relative(root, file).split(path.sep).join('/')] = await fs.readFile(file, 'utf8');
    }
  };
  await walk(root);
  return out;
};

describe('moving only the changes of a repository', () => {
  let remote: string, source: string, artifacts: string;
  beforeEach(async () => {
    state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-git-move-')));
    remote = path.join(state.root, 'remote.git');
    source = path.join(state.root, 'source');
    artifacts = path.join(state.root, 'outgoing');
    await fs.writeFile(
      path.join(state.root, 'git-global'),
      [
        '[user]',
        '  name = Test',
        '  email = test@example.com',
        '[init]',
        '  defaultBranch = main',
        `[url "${pathToFileUrl(remote)}"]`,
        `  insteadOf = ${URL}`,
        '[protocol "file"]',
        '  allow = always',
        '',
      ].join('\n'),
    );
    await git(state.root, 'init', '--bare', remote);
    await git(state.root, 'init', source);
    await git(source, 'remote', 'add', 'origin', URL);
    await write(path.join(source, 'app.txt'), 'v1\n');
    await write(path.join(source, '.gitignore'), '.env\nnode_modules/\n');
    await write(path.join(source, '.worktreeinclude'), '.env\n');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'first');
    await git(source, 'push', '-u', 'origin', 'main');
  });
  afterEach(async () => {
    await fs.rm(state.root, { recursive: true, force: true });
  });

  const workInProgress = async () => {
    await git(source, 'switch', '-c', 'cindy/fix-login');
    await write(path.join(source, 'app.txt'), 'v2\n');
    await git(source, 'commit', '-am', 'pushed');
    await git(source, 'push', '-u', 'origin', 'cindy/fix-login');
    await write(path.join(source, 'app.txt'), 'v3\n');
    await git(source, 'commit', '-am', 'local only');
    await write(path.join(source, 'staged.txt'), 'staged\n');
    await git(source, 'add', 'staged.txt');
    await write(path.join(source, 'app.txt'), 'v4 unstaged\n');
    await write(path.join(source, 'notes/new.txt'), 'untracked\n');
    await write(path.join(source, '.env'), 'SECRET=1\n');
    await write(path.join(source, 'node_modules/dep/index.js'), 'dependency\n');
  };

  const expectSameTask = async (checkout: string) => {
    expect(await files(checkout)).toEqual({
      '.gitignore': '.env\nnode_modules/\n',
      '.worktreeinclude': '.env\n',
      '.env': 'SECRET=1\n',
      'app.txt': 'v4 unstaged\n',
      'staged.txt': 'staged\n',
      'notes/new.txt': 'untracked\n',
    });
    expect((await git(checkout, 'rev-parse', 'HEAD')).trim()).toBe(
      (await git(source, 'rev-parse', 'HEAD')).trim(),
    );
    expect(await git(checkout, 'status', '--porcelain')).toBe(
      await git(source, 'status', '--porcelain'),
    );
  };

  it('packs only commits the remote lacks, the edits, and the files .worktreeinclude lists', async () => {
    await workInProgress();
    const before = await git(source, 'status', '--porcelain', '--ignored');
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    expect(snapshot).not.toBeNull();
    const pushed = (await git(source, 'rev-parse', 'origin/cindy/fix-login')).trim();
    expect(snapshot!.gitMove).toEqual({
      url: URL,
      prerequisites: [pushed],
      tree: expect.stringMatching(/^[a-f0-9]{40}$/),
      upstream: 'cindy/fix-login',
    });
    expect(await bundlePrerequisites(path.join(artifacts, 'repository.bundle'))).toEqual([pushed]);
    expect(Object.keys(snapshot!.archive.files)).toEqual(['.env']);
    expect(snapshot!.skipped).toEqual([]);
    expect(await git(source, 'for-each-ref', 'refs/cindy')).toBe('');
    expect(await git(source, 'status', '--porcelain', '--ignored')).toBe(before);
  });

  it('restores into a new worktree, deferring auto-maintenance only for the restore fetches', async () => {
    const existing = path.join(state.root, 'target-clone');
    await git(state.root, 'clone', URL, existing);
    await workInProgress();
    const id = randomUUID();
    const snapshot = await snapshotGitMove(source, artifacts, id);
    const found = await findMoveRepository(
      [path.join(state.root, 'missing'), existing],
      snapshot!.gitMove.url,
      () => {},
    );
    expect(found).toEqual({ root: existing, remote: 'origin' });
    await git(existing, 'config', 'maintenance.autoDetach', 'false');
    await git(existing, 'config', 'maintenance.commit-graph.enabled', 'true');
    await git(existing, 'config', 'maintenance.commit-graph.auto', '1');
    const worktree = await restoreIntoRepository(snapshot!, artifacts, found!, async (base, name, head) => {
      const dir = path.join(base, '.cindy-worktrees', name);
      await fs.appendFile(path.join(base, '.git', 'info', 'exclude'), '/.cindy-worktrees/\n');
      await git(base, 'worktree', 'add', '-b', `cindy/${name}`, dir, head);
      return { path: dir, branch: `cindy/${name}` };
    });
    expect(worktree.branch).toBe('cindy/fix-login');
    await expectSameTask(worktree.path);
    expect((await git(worktree.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).trim()).toBe(
      'origin/cindy/fix-login',
    );
    expect(await git(existing, 'for-each-ref', 'refs/cindy')).toBe('');
    expect(await git(existing, 'status', '--porcelain')).toBe('');
    const commitGraphChain = path.join(existing, '.git', 'objects', 'info', 'commit-graphs', 'commit-graph-chain');
    await expect(fs.access(commitGraphChain)).rejects.toMatchObject({ code: 'ENOENT' });
    await git(existing, 'fetch', '--no-tags', 'origin');
    await expect(fs.access(commitGraphChain)).resolves.toBeUndefined();
  });

  it('clones the repository when this computer has none', async () => {
    await workInProgress();
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    const target = path.join(state.root, 'new-project');
    await fs.mkdir(target);
    await restoreByCloning(snapshot!, artifacts, target);
    await expectSameTask(target);
    expect((await git(target, 'symbolic-ref', 'HEAD')).trim()).toBe('refs/heads/cindy/fix-login');
    expect((await git(target, 'rev-parse', '--abbrev-ref', '@{upstream}')).trim()).toBe(
      'origin/cindy/fix-login',
    );
    expect(await git(target, 'for-each-ref', 'refs/cindy')).toBe('');
  });

  it('clones in a pinned project child without walking the physical anchor parent', async () => {
    await workInProgress();
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    const child = path.join(state.root, 'existing-child');
    await fs.mkdir(child);
    const pinned = pinDirectory(state.root, child, { allowChildChanges: true });
    try {
      await restoreByCloning(snapshot!, artifacts, pinned.path, { projectDirectory: child });
    } finally {
      pinned.close();
    }
    await expectSameTask(child);
  });

  it('restores an ignored include removed from the index without undoing its staged deletion', async () => {
    const config = '.env';
    await write(path.join(source, config), 'committed config\n');
    await git(source, 'add', '--force', '--', config);
    await git(source, 'commit', '-m', 'track config');
    await git(source, 'rm', '--cached', '--', config);
    await write(path.join(source, config), 'local config\n');

    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    expect(Object.keys(snapshot!.archive.files)).toEqual([config]);
    const target = path.join(state.root, 'new-project');
    await fs.mkdir(target);
    await restoreByCloning(snapshot!, artifacts, target);

    expect(await fs.readFile(path.join(target, config), 'utf8')).toBe('local config\n');
    expect(await git(target, 'diff', '--cached', '--name-status', '--', config)).toBe('D\t.env\n');
  });

  it('restores nested included files when realpath spells an ordinary directory differently', async () => {
    await write(path.join(source, '.gitignore'), 'local/\n');
    await write(path.join(source, '.worktreeinclude'), 'local/nested/settings.txt\n');
    await write(path.join(source, 'local', 'nested', 'settings.txt'), 'source settings\n');
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    expect(Object.keys(snapshot!.archive.files)).toContain('local/nested/settings.txt');
    const checkout = path.join(await fs.realpath(state.root), 'target');
    await fs.mkdir(checkout);
    const realpath = fs.realpath.bind(fs);
    const canonical = vi.spyOn(fs, 'realpath').mockImplementation(async (directory, options) => {
      const resolved = await realpath(directory, options);
      return directory === path.join(checkout, 'local') ? resolved + path.sep : resolved;
    });
    try {
      await restoreByCloning(snapshot!, artifacts, checkout);
    } finally {
      canonical.mockRestore();
    }
    expect(await fs.readFile(path.join(checkout, 'local', 'nested', 'settings.txt'), 'utf8')).toBe('source settings\n');
  });

  it('does not overwrite existing files or write through linked directories when restoring includes', async () => {
    await write(path.join(source, '.gitignore'), '.env\nlocal/\n');
    await write(path.join(source, '.worktreeinclude'), '.env\nlocal/settings.txt\n');
    await write(path.join(source, '.env'), 'source config\n');
    await write(path.join(source, 'local', 'settings.txt'), 'source settings\n');
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    expect(Object.keys(snapshot!.archive.files)).toContain('local/settings.txt');

    const existing = path.join(state.root, 'target-clone');
    const checkout = path.join(state.root, 'target-worktree');
    const outside = path.join(state.root, 'outside');
    await fs.mkdir(outside);
    await git(state.root, 'clone', URL, existing);
    await restoreIntoRepository(snapshot!, artifacts, { root: existing, remote: 'origin' }, async (base, _name, head) => {
      const branch = 'cindy/moved-task';
      await git(base, 'worktree', 'add', '-b', branch, checkout, head);
      await write(path.join(checkout, '.env'), 'target config\n');
      await fs.symlink(outside, path.join(checkout, 'local'), process.platform === 'win32' ? 'junction' : 'dir');
      return { path: checkout, branch };
    });

    expect(await fs.readFile(path.join(checkout, '.env'), 'utf8')).toBe('target config\n');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('says the repository is unavailable, leaving the folder empty, when the clone fails', async () => {
    await workInProgress();
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    await fs.rm(remote, { recursive: true });
    const target = path.join(state.root, 'new-project');
    await fs.mkdir(target);
    await expect(restoreByCloning(snapshot!, artifacts, target)).rejects.toThrow(
      'MIGRATION_REPOSITORY_UNAVAILABLE',
    );
    expect(await fs.readdir(target)).toEqual([]);
  });

  it.each(['bundle', 'overlay'] as const)('empties a failed clone after %s and can restore into the same folder', async (stage) => {
    await workInProgress();
    const snapshot = (await snapshotGitMove(source, artifacts, randomUUID()))!;
    const damaged = path.join(artifacts, stage === 'bundle' ? 'repository.bundle' : snapshot.archive.file);
    const backup = damaged + '.saved';
    await fs.rename(damaged, backup);
    const target = path.join(state.root, 'new-project');
    await fs.mkdir(target);

    await expect(restoreByCloning(snapshot, artifacts, target)).rejects.toThrow();
    expect(await fs.readdir(target)).toEqual([]);
    await fs.rename(backup, damaged);
    await restoreByCloning(snapshot, artifacts, target);
    expect((await git(target, 'rev-parse', 'HEAD')).trim()).toBe(snapshot.git!.head);
  });

  it('says the repository is unavailable when the remote no longer has the base commits', async () => {
    const existing = path.join(state.root, 'target-clone');
    await git(state.root, 'clone', URL, existing);
    await workInProgress();
    const snapshot = await snapshotGitMove(source, artifacts, randomUUID());
    await git(source, 'push', 'origin', '--delete', 'cindy/fix-login');
    await git(remote, 'gc', '--prune=now');
    const create = vi.fn();
    await expect(
      restoreIntoRepository(snapshot!, artifacts, { root: existing, remote: 'origin' }, create),
    ).rejects.toThrow('MIGRATION_REPOSITORY_UNAVAILABLE');
    expect(create).not.toHaveBeenCalled();
  });

  it('leaves folders it cannot rebuild from a remote to the whole-folder copy', async () => {
    const none = path.join(state.root, 'no-remote');
    await git(state.root, 'init', none);
    await write(path.join(none, 'a.txt'), 'a');
    await git(none, 'add', '.');
    await git(none, 'commit', '-m', 'a');
    expect(await snapshotGitMove(none, artifacts, randomUUID())).toBeNull();
    await git(none, 'remote', 'add', 'origin', remote);
    await git(none, 'fetch', 'origin');
    expect(await snapshotGitMove(none, artifacts, randomUUID())).toBeNull();
    await git(source, 'init', 'vendor/lib');
    expect(await snapshotGitMove(source, artifacts, randomUUID())).toBeNull();
    const plain = path.join(state.root, 'plain');
    await fs.mkdir(plain);
    expect(await snapshotGitMove(plain, artifacts, randomUUID())).toBeNull();
  });

  it('leaves changed files Git stores through a filter, such as Git LFS, to the whole-folder copy', async () => {
    await git(source, 'config', 'filter.lfs.clean', 'git hash-object --stdin');
    await write(path.join(source, '.gitattributes'), '*.bin filter=lfs\n');
    await write(path.join(source, 'model.bin'), 'v1');
    await git(source, 'add', '.');
    await git(source, 'commit', '-m', 'track model');
    await git(source, 'push', 'origin', 'main');
    await write(path.join(source, 'app.txt'), 'edited\n');
    expect(await snapshotGitMove(source, artifacts, randomUUID())).not.toBeNull();

    await write(path.join(source, 'model.bin'), 'staged, never pushed');
    await git(source, 'add', 'model.bin');
    await write(path.join(source, 'model.bin'), 'v1');
    expect(await snapshotGitMove(source, artifacts, randomUUID())).toBeNull();
    expect(await git(source, 'for-each-ref', 'refs/cindy')).toBe('');
    await git(source, 'reset', '-q', '--', 'model.bin');
    await write(path.join(source, 'weights', 'new.bin'), 'new, never pushed');
    expect(await snapshotGitMove(source, artifacts, randomUUID())).toBeNull();
    await fs.rm(path.join(source, 'weights'), { recursive: true });
    await write(path.join(source, 'model.bin'), 'v2, never pushed');
    expect(await snapshotGitMove(source, artifacts, randomUUID())).toBeNull();
    expect(await estimateGitMove(source, () => {})).toBeNull();
  });

  it('never sends a remote address that carries a query or fragment', async () => {
    await workInProgress();
    const snapshot = (await snapshotGitMove(source, artifacts, randomUUID()))!;
    for (const url of [`${URL}?access_token=secret`, `${URL}#secret`]) {
      await git(source, 'remote', 'set-url', 'origin', url);
      expect(await snapshotGitMove(source, artifacts, randomUUID())).toBeNull();
      const target = await fs.mkdtemp(path.join(state.root, 'new-project-'));
      await expect(
        restoreByCloning({ ...snapshot, gitMove: { ...snapshot.gitMove, url } }, artifacts, target),
      ).rejects.toThrow('MIGRATION_INVALID_MANIFEST');
    }
  });

  it('deletes the branch of an unused move worktree only once no worktree has it', async () => {
    const dir = path.join(source, '.cindy-worktrees', 'swift-otter');
    await git(source, 'worktree', 'add', '-b', 'cindy/swift-otter', dir);
    await expect(deleteMoveBranch(source, 'cindy/swift-otter')).rejects.toThrow();
    await git(source, 'worktree', 'remove', dir);
    await deleteMoveBranch(source, 'cindy/swift-otter');
    expect(await git(source, 'branch', '--list', 'cindy/swift-otter')).toBe('');
  });
});

function pathToFileUrl(file: string) {
  return `file://${file.split(path.sep).join('/')}`;
}

describe('remote addresses', () => {
  it('keeps only addresses another computer can reach, without embedded credentials', () => {
    expect(portableRemoteUrl('https://user:token@github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(portableRemoteUrl('https://ghp_secret@github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(portableRemoteUrl('ssh://git@host.example:2222/a/b.git')).toBe('ssh://git@host.example:2222/a/b.git');
    expect(portableRemoteUrl('git@github.com:a/b.git')).toBe('git@github.com:a/b.git');
    expect(portableRemoteUrl('/Users/me/repo.git')).toBeNull();
    expect(portableRemoteUrl('file:///Users/me/repo.git')).toBeNull();
    expect(portableRemoteUrl('C:\\repo')).toBeNull();
    expect(portableRemoteUrl('../repo')).toBeNull();
  });

  it('recognises one repository however its address is written', () => {
    const id = remoteIdentity('https://github.com/Owner/Repo');
    expect(id).toBe('github.com/owner/repo');
    expect(remoteIdentity('git@github.com:owner/repo.git')).toBe(id);
    expect(remoteIdentity('ssh://git@github.com/owner/repo.git')).toBe(id);
    expect(remoteIdentity('https://token@github.com/owner/repo.git/')).toBe(id);
    expect(remoteIdentity('https://github.com/owner/other')).not.toBe(id);
    expect(remoteIdentity('https://github.com:443/owner/repo.git')).toBe(id);
    expect(remoteIdentity('ssh://git@github.com:22/owner/repo.git')).toBe(id);
    const custom = remoteIdentity('ssh://git@example.test:2222/team/app.git');
    expect(remoteIdentity('ssh://git@EXAMPLE.test:2222/team/app.git')).toBe(custom);
    expect(remoteIdentity('ssh://git@example.test:2222/Team/app.git')).not.toBe(custom);
    expect(remoteIdentity('ssh://git@example.test:3333/team/app.git')).not.toBe(custom);
    expect(remoteIdentity('git@example.test:team/app.git')).not.toBe(custom);
    expect(remoteIdentity('git@example.test:/team/app.git')).toBe(remoteIdentity('ssh://git@example.test:22/team/app.git'));
    expect(remoteIdentity('git@example.test:team/app.git')).not.toBe(remoteIdentity('git@example.test:/team/app.git'));
  });

  it('keeps the source worktree name for a Cindy branch only', () => {
    expect(worktreeNameFor('refs/heads/cindy/fix-login')).toBe('fix-login');
    expect(worktreeNameFor('refs/heads/main')).toBe('');
    expect(worktreeNameFor('refs/heads/feature/x')).toBe('');
    expect(worktreeNameFor('refs/heads/cindy/Bad_Name')).toBe('');
    expect(worktreeNameFor(null)).toBe('');
  });
});
