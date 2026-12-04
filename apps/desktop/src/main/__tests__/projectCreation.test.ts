// Unit: project-settings v7 requires optional directories and clone failure recovery.
// Existing registration tests require an existing folder and cannot cover allocation.
// Minimum failures: two creates with the same name; rejected clone; owner switch.
// Exercises prepareNewProject on isolated temporary folders with injected Git.
import fs, { realpath, mkdtemp, mkdir, readdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitRunError } from '../git-review/gitRunner';
import { inspectProjectFolder, prepareNewProject } from '../projectCreation';
import {
  isExplicitProjectRepositoryAddress,
  parseProjectRepository,
  projectCreationFolderName,
} from '@cindy/maker-shared/project-alias-sync';
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: vi.fn(async () => undefined),
}));
vi.mock('../dialogue-workspace-settings.js', () => ({ dialogueWorkspaceRoots: () => [] }));
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-create-project-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const deps = () => ({
  root: async () => root,
  git: vi.fn<typeof import('../git-review/gitRunner').runGit>(async () => ({
    stdout: '',
    stderr: '',
    exitCode: 0,
  })),
  github: async () => '/tools/gh',
});
it.each([
  ['https://git.example.com/repo.git', 'https://git.example.com/repo.git', 'repo'],
  ['git.example.com/group/repo', 'https://git.example.com/group/repo.git', 'repo'],
  ['https://github.com/org/repo', 'https://github.com/org/repo.git', 'repo'],
  [
    'https://gitlab.example.com/group/sub/repo/-/tree/main',
    'https://gitlab.example.com/group/sub/repo.git',
    'repo',
  ],
  ['git@gitlab.example.com:group/repo.git', 'ssh://git@gitlab.example.com/group/repo.git', 'repo'],
  [
    'ssh://git@gitlab.example.com:2222/group/repo.git',
    'ssh://git@gitlab.example.com:2222/group/repo.git',
    'repo',
  ],
])('recognizes repository address %s', (input, url, name) => {
  expect(parseProjectRepository(input)).toEqual({ url, name });
});
it.each([
  'file:///tmp/repo',
  'ext::evil',
  '/home/user/repo',
  'https://token:password@github.com/a/b',
  'https://token@github.com/a/b',
  '-c',
  'bad address',
  'https://github.com/a/%2e%2e/b',
  'ssh://-oProxyCommand=x@gitlab.com/a/b',
  // CodeQL #518: the old implicit-host regex backtracked on repeated "-.".
  // Keep malformed input at the parser's public 4096-character boundary.
  '-.'.repeat(2048),
  '-.'.repeat(2000) + '/',
])('rejects non-repository or credential-bearing input %s', (input) => {
  expect(parseProjectRepository(input)).toBeNull();
});
it('allocates non-conflicting directories atomically without replacing existing contents', async () => {
  await mkdir(path.join(root, 'Demo'));
  await writeFile(path.join(root, 'Demo', 'keep'), 'mine');
  const results = await Promise.all([
    prepareNewProject({ name: 'Demo' }, () => {}, deps()),
    prepareNewProject({ name: 'Demo' }, () => {}, deps()),
  ]);
  expect(new Set(results.map((row) => row.directory))).toEqual(
    new Set([path.join(root, 'Demo-2'), path.join(root, 'Demo-3')]),
  );
  expect(await readFile(path.join(root, 'Demo', 'keep'), 'utf8')).toBe('mine');
});
// Unit: the create form needs the first free sibling and whether it may offer to reuse the base.
it('checks only the sanitized siblings and skips files as well as directories', async () => {
  await mkdir(path.join(root, 'A-B'));
  await writeFile(path.join(root, 'A-B-2'), 'existing project');
  expect(await inspectProjectFolder('A/B', root)).toEqual({
    requestedPath: path.join(root, 'A-B'), existingKind: 'directory', availablePath: path.join(root, 'A-B-3'),
  });
  expect((await inspectProjectFolder('A-B-2', root)).existingKind).toBe('other');
  expect(await readdir(root)).toEqual(['A-B', 'A-B-2']);
});
// #15174: choosing the occupied folder itself must reuse it and preserve its files.
it('uses the explicitly selected non-empty folder even when its name matches the project', async () => {
  const folder = path.join(root, 'Demo');
  await mkdir(folder);
  await writeFile(path.join(folder, 'notes.txt'), 'existing project');
  const prepared = await prepareNewProject({ name: 'Demo', directory: folder }, () => {}, deps());
  expect(prepared.directory).toBe(folder);
  await prepared.cleanup();
  expect(await readdir(root)).toEqual(['Demo']);
  expect(await readFile(path.join(folder, 'notes.txt'), 'utf8')).toBe('existing project');
});
it('clones with argument boundaries and keeps SSH ports', async () => {
  const d = deps();
  const prepared = await prepareNewProject(
    { repositoryUrl: 'ssh://git@gitlab.example.com:2222/group/repo' },
    () => {},
    d,
  );
  expect(d.git.mock.calls[0]?.[1]).toMatchObject({ cloneIdleTimeoutMs: 300_000, timeoutMs: 3_600_000, killProcessGroup: true });
  expect(d.git.mock.calls[0]?.[0]).toEqual([
    '-c',
    'core.hooksPath=',
    'clone',
    '--progress',
    '--',
    'ssh://git@gitlab.example.com:2222/group/repo.git',
    prepared.directory,
  ]);
});
// #15173 (unit): a partial clone can fail at Cindy's deadline or exit with a
// Git diagnostic mentioning a timeout. Only the former reports the deadline.
it.each([
  [300_000, true, 'Git reported no clone progress for 5 minutes. The clone timed out.'],
  [3_600_000, false, 'Repository clone timed out after 60 minutes.'],
  [undefined, false, 'Could not clone repository. Check its address and Git access on this computer.'],
] as const)('reports clone failure with deadline %s and cleans its partial directory', async (timeoutMs, cloneStalled, message) => {
  await mkdir(path.join(root, 'keep'));
  const d = deps();
  d.git.mockImplementationOnce(async (args) => {
    await writeFile(path.join(args[args.length - 1]!, 'partial'), 'incomplete');
    throw new GitRunError({
      args, timeoutMs, cloneStalled, exitCode: timeoutMs ? null : 128, stdout: '',
      stderr: 'connection timed out: private diagnostic',
    });
  });
  await expect(
    prepareNewProject({ repositoryUrl: 'https://gitlab.com/g/repo' }, () => {}, d),
  ).rejects.toMatchObject({ message: `[PRECONDITION_FAILED] ${message}` });
  expect(await readdir(root)).toEqual(['keep']);
});
// #15627 (unit): the previous timeout test assumes cleanup succeeds. Inject the
// Windows sharing violation at the removal boundary and assert the public error
// and the resulting on-disk state for a released or continuously held lock.
it.each([false, true])('preserves the clone timeout when the cleanup lock persists: %s', async (persistentLock) => {
  const d = deps();
  d.git.mockImplementationOnce(async (args) => {
    await writeFile(path.join(args[args.length - 1]!, 'partial'), 'incomplete');
    throw new GitRunError({
      args, timeoutMs: 300_000, cloneStalled: true, exitCode: null, stdout: '', stderr: '',
    });
  });
  const busy = Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
  const remove = vi.spyOn(fs, 'rm');
  const retryDelay = vi.mocked(delay);
  retryDelay.mockClear();
  if (persistentLock) remove.mockRejectedValue(busy);
  else remove.mockRejectedValueOnce(busy);
  try {
    await expect(
      prepareNewProject({ name: 'stalled', repositoryUrl: 'https://gitlab.com/g/repo' }, () => {}, d),
    ).rejects.toMatchObject({
      message: '[PRECONDITION_FAILED] Git reported no clone progress for 5 minutes. The clone timed out.',
    });
    expect(await readdir(root)).toEqual(persistentLock ? ['stalled'] : []);
    expect(retryDelay.mock.calls.map(([ms]) => ms)).toEqual(persistentLock ? [100, 200, 400] : [100]);
  } finally {
    remove.mockRestore();
  }
});
// #15627 (unit): while the retry is waiting, a directory can be replaced.
// A failed removal followed by a rename and mkdir must leave the new files intact.
it('leaves a replacement directory with a reused inode intact after a clone cleanup retry', async () => {
  const stalled = path.join(root, 'stalled');
  const d = deps();
  d.git.mockRejectedValueOnce(new GitRunError({
    args: [], timeoutMs: 300_000, cloneStalled: true, exitCode: null, stdout: '', stderr: '',
  }));
  const remove = vi.spyOn(fs, 'rm').mockRejectedValueOnce(
    Object.assign(new Error('sharing violation'), { code: 'EBUSY' }),
  );
  const stat = vi.spyOn(fs, 'lstat');
  vi.mocked(delay).mockImplementationOnce(async () => {
    const original = await fs.lstat(stalled, { bigint: true });
    await rename(stalled, path.join(root, 'original'));
    await mkdir(stalled);
    await writeFile(path.join(stalled, 'keep'), 'replacement');
    const replacement = await fs.lstat(stalled, { bigint: true });
    replacement.dev = original.dev;
    replacement.ino = original.ino;
    replacement.birthtimeNs = original.birthtimeNs + 1n;
    stat.mockResolvedValueOnce(replacement);
  });
  try {
    await expect(
      prepareNewProject({ name: 'stalled', repositoryUrl: 'https://gitlab.com/g/repo' }, () => {}, d),
    ).rejects.toMatchObject({
      message: '[PRECONDITION_FAILED] Git reported no clone progress for 5 minutes. The clone timed out.',
    });
    expect(await readFile(path.join(stalled, 'keep'), 'utf8')).toBe('replacement');
  } finally {
    stat.mockRestore();
    remove.mockRestore();
  }
});
it('never clones over a non-empty selected directory', async () => {
  await writeFile(path.join(root, 'keep'), 'mine');
  const d = deps();
  await expect(
    prepareNewProject({ directory: root, repositoryUrl: 'https://github.com/a/b' }, () => {}, d),
  ).rejects.toThrow('empty directory');
  expect(d.git).not.toHaveBeenCalled();
  expect(await readFile(path.join(root, 'keep'), 'utf8')).toBe('mine');
});
it('cleans an allocated folder when the account changes during cloning', async () => {
  let current = true;
  const d = deps();
  d.git.mockImplementationOnce(async () => {
    current = false;
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  await expect(
    prepareNewProject(
      { repositoryUrl: 'https://gitlab.com/g/repo' },
      () => {
        if (!current) throw Error('owner changed');
      },
      d,
    ),
  ).rejects.toThrow('owner changed');
  expect(await readdir(root)).toEqual([]);
});
it('makes safe folder names across platforms', () => {
  expect(projectCreationFolderName('../CON')).toBe('..-CON');
  expect(projectCreationFolderName('CON')).toBe('Project');
  expect(projectCreationFolderName('示例 / demo')).toBe('示例 - demo');
});

// CodeQL #518: explicit-paste recognition shares the hostname scan with parsing.
// Unit regression: plain slash names must remain names; malformed dot runs and
// actual HTTPS/SSH/hostname addresses must not require the old ambiguous regex.
it.each([
  ['Design/2027', false],
  ['org/repo', false],
  ['https://github.com/org/repo', true],
  ['SSH://git@git.example.com/group/repo', true],
  ['git@git.example.com:group/repo', true],
  ['git.example.com/group/repo', true],
  ['-.'.repeat(2048), false],
] as const)('recognizes an explicit pasted address: %s', (input, expected) => {
  expect(isExplicitProjectRepositoryAddress(input)).toBe(expected);
});

// Unit: native consent must match the URL and collision-resolved location actually given to Git.
it('cancels before using credentials, then imports to the exact confirmed destination on retry', async () => {
  const d = deps();
  const github = vi.fn(d.github);
  await mkdir(path.join(root, 'demo'));
  const destination = path.join(root, 'demo-2');
  const confirmImport = vi.fn(async (url: string, directory: string) => {
    expect([url, directory]).toEqual(['https://github.com/team/demo.git', destination]);
    expect(d.git).not.toHaveBeenCalled();
  });
  const input = { repositoryUrl: 'https://github.com/team/demo', confirmImport };
  confirmImport.mockRejectedValueOnce(new Error('cancelled'));
  await expect(prepareNewProject(input, () => {}, { ...d, github })).rejects.toThrow('cancelled');
  expect(github).not.toHaveBeenCalled();
  expect(d.git).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(['demo']);
  await prepareNewProject(input, () => {}, { ...d, github });
  expect(d.git.mock.calls[0]![0].slice(-2)).toEqual(confirmImport.mock.calls[1]);
});
