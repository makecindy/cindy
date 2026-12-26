import fs, { realpath, mkdtemp, mkdir, readdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitRunError } from '../git-review/gitRunner';
import {
  classifyCloneError,
  inspectProjectFolder,
  prepareNewProject,
  reserveNewProject,
  runReservedRepositoryClone,
  sanitizeCloneDiagnosticText,
} from '../projectCreation';
import {
  isExplicitProjectRepositoryAddress,
  parseProjectRepository,
  projectCreationFolderName,
} from '@cindy/maker-shared/project-alias-sync';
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
  '-.'.repeat(2048),
  '-.'.repeat(2000) + '/',
])('rejects non-repository or credential-bearing input %s', (input) => {
  expect(parseProjectRepository(input)).toBeNull();
});
it('reserves the previewed child under the selected parent for this import only', async () => {
  const parent = path.join(root, 'selected');
  await mkdir(parent);
  await mkdir(path.join(parent, 'Demo'));
  const preview = await inspectProjectFolder('Demo', parent);
  const confirmImport = vi.fn(async () => {});
  const input = { name: 'Demo', repositoryUrl: 'https://example.com/team/demo.git', importParent: parent,
    previewPath: preview.availablePath, confirmImport };
  const reserved = await reserveNewProject(input, () => {}, deps());
  expect(reserved.directory).toBe(path.join(parent, 'Demo-2'));
  expect(confirmImport).toHaveBeenCalledWith(input.repositoryUrl, reserved.directory);
  await expect(reserveNewProject(input, () => {}, deps())).rejects.toThrow();
  expect(await readdir(parent)).toEqual(['Demo', 'Demo-2']);
  await reserved.cleanup();
  await expect(reserveNewProject({ ...input, confirmImport: async () => { throw new Error('cancelled'); } },
    () => {}, deps())).rejects.toThrow('cancelled');
  expect(await readdir(parent)).toEqual(['Demo']);
  const next = await reserveNewProject({ name: 'Demo' }, () => {}, deps());
  expect(next.directory).toBe(path.join(root, 'Demo'));
  await next.cleanup();
});

it('only tries to create the repository folder under a filesystem root', async () => {
  const volume = path.parse(root).root;
  const d = { ...deps(), root: async () => volume };
  const denied = Object.assign(new Error('permission denied'), { code: 'EPERM' });
  const create = vi.spyOn(fs, 'mkdir').mockRejectedValue(denied);
  try {
    await expect(
      prepareNewProject({ repositoryUrl: 'https://git.example.com/demo.git' }, () => {}, d),
    ).rejects.toBe(denied);
    expect(create.mock.calls).toEqual([[path.join(volume, 'demo')]]);
    expect(d.git).not.toHaveBeenCalled();
  } finally {
    create.mockRestore();
  }
});
it('creates missing project parent directories before reserving the repository folder', async () => {
  const parent = path.join(root, 'missing', 'projects');
  const reserved = await reserveNewProject(
    { repositoryUrl: 'https://git.example.com/demo.git' },
    () => {},
    { ...deps(), root: async () => parent },
  );
  expect(reserved.directory).toBe(path.join(parent, 'demo'));
  expect(await readdir(parent)).toEqual(['demo']);
  await reserved.cleanup();
  expect(await readdir(parent)).toEqual([]);
});
it('reserves a previewed folder when a missing creation root is under a symlinked parent', async () => {
  const realParent = path.join(root, 'real');
  const linkedParent = path.join(root, 'link');
  await mkdir(realParent);
  await symlink(realParent, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
  const missingRoot = path.join(linkedParent, 'missing', 'projects');
  const preview = await inspectProjectFolder('demo', missingRoot);
  const reserved = await reserveNewProject(
    { repositoryUrl: 'https://git.example.com/demo.git', previewPath: preview.availablePath },
    () => {},
    { ...deps(), root: async () => missingRoot },
  );
  expect(reserved.directory).toBe(path.join(realParent, 'missing', 'projects', 'demo'));
  await reserved.cleanup();
});
it.runIf(process.platform !== 'win32')('preserves trailing spaces in an existing parent of a missing root', async () => {
  const parent = path.join(root, 'Work ');
  await mkdir(parent);
  const missingRoot = path.join(parent, 'Projects');
  const preview = await inspectProjectFolder('demo', missingRoot);
  expect(preview.availablePath).toBe(path.join(missingRoot, 'demo'));
  const reserved = await reserveNewProject(
    { name: 'demo', previewPath: preview.availablePath },
    () => {},
    { ...deps(), root: async () => missingRoot },
  );
  expect(reserved.directory).toBe(preview.availablePath);
  await reserved.cleanup();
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
it('checks only the sanitized siblings and skips files as well as directories', async () => {
  await mkdir(path.join(root, 'A-B'));
  await writeFile(path.join(root, 'A-B-2'), 'existing project');
  expect(await inspectProjectFolder('A/B', root)).toEqual({
    requestedPath: path.join(root, 'A-B'), existingKind: 'directory', availablePath: path.join(root, 'A-B-3'),
  });
  expect((await inspectProjectFolder('A-B-2', root)).existingKind).toBe('other');
  expect(await readdir(root)).toEqual(['A-B', 'A-B-2']);
});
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
it('preserves the clone timeout without retrying a busy directory by path', async () => {
  const d = deps();
  d.git.mockImplementationOnce(async (args) => {
    await writeFile(path.join(args[args.length - 1]!, 'partial'), 'incomplete');
    throw new GitRunError({
      args, timeoutMs: 300_000, cloneStalled: true, exitCode: null, stdout: '', stderr: '',
    });
  });
  const remove = vi.spyOn(fs, 'rm').mockRejectedValueOnce(
    Object.assign(new Error('sharing violation'), { code: 'EBUSY' }),
  );
  try {
    await expect(
      prepareNewProject({ name: 'stalled', repositoryUrl: 'https://gitlab.com/g/repo' }, () => {}, d),
    ).rejects.toMatchObject({
      message: '[PRECONDITION_FAILED] Git reported no clone progress for 5 minutes. The clone timed out.',
    });
    expect(await readFile(path.join(root, 'stalled', 'partial'), 'utf8')).toBe('incomplete');
  } finally {
    remove.mockRestore();
  }
});
it.each(['selected', 'replacement', 'unconfirmed'] as const)('retains the %s folder after clone timeout', async (kind) => {
  const directory = path.join(root, 'demo');
  if (kind === 'selected') await mkdir(directory);
  const d = deps();
  d.git.mockImplementationOnce(async () => {
    if (kind === 'replacement') {
      await fs.rename(directory, path.join(root, 'original'));
      await mkdir(directory);
    }
    await writeFile(path.join(directory, 'keep'), kind);
    throw new GitRunError({
      args: [], exitCode: null, stdout: '', stderr: '', timeoutMs: 300_000,
      cloneStalled: true, cloneCleanupUnconfirmed: kind === 'unconfirmed',
    });
  });
  await expect(prepareNewProject({
    directory: kind === 'selected' ? directory : undefined,
    name: 'demo', repositoryUrl: 'https://gitlab.com/g/repo',
  }, () => {}, d)).rejects.toThrow('no clone progress for 5 minutes');
  expect(await readFile(path.join(directory, 'keep'), 'utf8')).toBe(kind);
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

it('passes --depth 1 when shallow clone is requested and cleans up on abort', async () => {
  const d = deps();
  const controller = new AbortController();
  d.git.mockImplementationOnce(async (args, options) => {
    expect(args).toContain('--depth');
    expect(args).toContain('1');
    expect(options?.signal).toBe(controller.signal);
    await writeFile(path.join(args[args.length - 1]!, 'partial'), 'tmp');
    throw new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' });
  });
  await expect(
    prepareNewProject(
      {
        name: 'shallow-repo',
        repositoryUrl: 'https://github.com/org/repo',
        shallow: true,
        signal: controller.signal,
      },
      () => {},
      d,
    ),
  ).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
  expect(await readdir(root)).toEqual([]);
});

it('classifies clone errors and sanitizes credentials in diagnostics', () => {
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], timeoutMs: 300_000, cloneStalled: true, exitCode: null, stdout: '', stderr: '' }),
    ).reason,
  ).toBe('stalled_timeout');
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], timeoutMs: 3_600_000, exitCode: null, stdout: '', stderr: '' }),
    ).reason,
  ).toBe('timeout');
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], aborted: true, exitCode: null, stdout: '', stderr: '' }),
    ).reason,
  ).toBe('cancelled');
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], exitCode: 128, stdout: '', stderr: 'fatal: Authentication failed for https://user:secret@example.com/r.git' }),
    ).reason,
  ).toBe('auth_failed');
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], exitCode: 128, stdout: '', stderr: 'ERROR: Repository not found.' }),
    ).reason,
  ).toBe('not_found');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/org/missing.git/': The requested URL returned error: 404",
      }),
    ).reason,
  ).toBe('not_found');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/openssl/missing.git/': The requested URL returned error: 404",
      }),
    ).reason,
  ).toBe('not_found');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: could not create work tree dir 'C:\\Projects\\Demo': Access is denied",
      }),
    ).reason,
  ).toBe('unknown');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "remote: Access denied\nfatal: unable to access 'https://git.example.com/a/b.git/'",
      }),
    ).reason,
  ).toBe('auth_failed');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/org/private.git/': The requested URL returned error: 403",
      }),
    ).reason,
  ).toBe('auth_failed');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
      }),
    ).reason,
  ).toBe('auth_failed');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': SSL certificate problem: unable to get local issuer certificate",
      }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': Couldn't connect to server",
      }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': SSL peer certificate or SSH remote key was not OK",
      }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': HTTP/2 stream 1 was not closed cleanly: INTERNAL_ERROR",
      }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access 'https://github.com/openssl/openssl.git/': The requested URL returned error: 400",
      }),
    ).reason,
  ).toBe('unknown');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: "fatal: unable to access '/etc/gitconfig': Permission denied",
      }),
    ).reason,
  ).toBe('unknown');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: Could not read from remote repository.',
      }),
    ).reason,
  ).toBe('not_found');
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], exitCode: 128, stdout: '', stderr: 'fatal: unable to access: Could not resolve host: github.com' }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: 'ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.',
      }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({
        args: ['clone'],
        exitCode: 128,
        stdout: '',
        stderr: 'ssh: connect to host git.internal port 22: Connection refused\nfatal: Could not read from remote repository.',
      }),
    ).reason,
  ).toBe('network_error');
  expect(
    classifyCloneError(
      new GitRunError({ args: ['clone'], exitCode: 128, stdout: '', stderr: 'fatal: write error: No space left on device' }),
    ).reason,
  ).toBe('disk_full');
  expect(sanitizeCloneDiagnosticText('https://user:ghp_secret@github.com/a/b.git')).not.toContain('ghp_secret');
});

it('never deletes files inside an explicit user-chosen directory when clone fails or is cancelled', async () => {
  const chosen = path.join(root, 'user-chosen');
  await mkdir(chosen);
  const env = deps();

  const reservedBeforeClone = await reserveNewProject(
    { directory: chosen, repositoryUrl: 'https://github.com/org/repo' },
    () => {},
    env,
  );
  expect(reservedBeforeClone.owned).toBe(false);
  await writeFile(path.join(chosen, 'keep-me.txt'), 'important');
  await expect(
    runReservedRepositoryClone(reservedBeforeClone, { assertCurrent: () => {} }, env),
  ).rejects.toThrow(/empty directory/);
  await reservedBeforeClone.cleanup();
  expect(await readFile(path.join(chosen, 'keep-me.txt'), 'utf8')).toBe('important');

  await rm(path.join(chosen, 'keep-me.txt'));
  env.git.mockImplementationOnce(async (args) => {
    await writeFile(path.join(chosen, 'concurrent-user-file.txt'), 'do-not-delete');
    throw new GitRunError({
      args,
      exitCode: 128,
      stdout: '',
      stderr: 'fatal: early EOF',
    });
  });
  const reservedMidClone = await reserveNewProject(
    { directory: chosen, repositoryUrl: 'https://github.com/org/repo' },
    () => {},
    env,
  );
  await expect(
    runReservedRepositoryClone(reservedMidClone, { assertCurrent: () => {} }, env),
  ).rejects.toThrow();
  await reservedMidClone.cleanup();
  expect(await readFile(path.join(chosen, 'concurrent-user-file.txt'), 'utf8')).toBe('do-not-delete');

  await rm(path.join(chosen, 'concurrent-user-file.txt'));
  const controller = new AbortController();
  env.git.mockImplementationOnce(async (args) => {
    await writeFile(path.join(chosen, 'added-during-clone.txt'), 'keep-on-cancel');
    throw new GitRunError({
      args,
      aborted: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    });
  });
  const reservedCancel = await reserveNewProject(
    { directory: chosen, repositoryUrl: 'https://github.com/org/repo' },
    () => {},
    env,
  );
  await expect(
    runReservedRepositoryClone(
      reservedCancel,
      { signal: controller.signal, assertCurrent: () => {} },
      env,
    ),
  ).rejects.toThrow();
  await reservedCancel.cleanup();
  expect(await readFile(path.join(chosen, 'added-during-clone.txt'), 'utf8')).toBe('keep-on-cancel');
});
