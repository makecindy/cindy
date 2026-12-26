import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { create as tarCreate, Header, list as tarList } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withUnverifiedPnpmEnv } from '../sourcePnpm';

import {
  createCindyMakeWorktree,
  installCindyMakeWorktree,
  isCindyMakeWorktreePath,
  prepareCindyMakeWorkspace,
} from '../taskWorkspace';

vi.mock('../sourceContent', () => ({
  contentRef: vi.fn(async () => undefined),
  snapshotContent: vi.fn(async () => 'f'.repeat(40)),
  applyContent: vi.fn(async () => {}),
  taskContentRef: (run: string) => 'refs/cindy-make/tasks/' + run + '/base',
}));

describe('prepareCindyMakeWorkspace', () => {
  let userData: string;
  beforeEach(async () => {
    userData = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-workspace-'));
    await mkdir(path.join(userData, 'cindy-make', 'source', '.git'), { recursive: true });
  });
  afterEach(async () => {
    await rm(userData, { recursive: true, force: true });
  });

  it('branches a new worktree off the personal baseline and installs dependencies', async () => {
    const git = vi.fn(async (_env: NodeJS.ProcessEnv, args: string[]) => {
      if (args[0] === 'branch' && args[1] === '--show-current') return 'cindy-personal';
      if (args[0] === 'branch' && args[2] === 'cindy-personal') return '  cindy-personal\n';
      if (args[0] === 'branch') return '';
      if (args[0] === 'rev-parse') return 'abcdef1234567\n';
      if (args[0] === 'worktree' || args[0] === 'update-ref') return '';
      throw new Error(`unexpected ${args.join(' ')}`);
    });
    const pnpm = vi.fn(async () => undefined);
    const phases: string[] = [];
    const workspace = await prepareCindyMakeWorkspace(
      userData,
      'run-1',
      new AbortController().signal,
      { processEnvironment: { PATH: '' }, git, pnpm },
      (phase) => phases.push(phase),
    );
    const worktreePath = path.join(userData, 'cindy-make', 'worktrees', 'run-1');
    expect(workspace).toEqual({
      path: worktreePath,
      branch: 'cindy-make/run-1',
      baseCommit: 'abcdef1234567',
    });
    expect(git).toHaveBeenCalledWith(
      expect.anything(),
      ['worktree', 'add', '-b', 'cindy-make/run-1', worktreePath, 'cindy-personal'],
      path.join(userData, 'cindy-make', 'source'),
      expect.anything(),
    );
    expect(pnpm).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--frozen-lockfile', '--prefer-offline', '--prod=false'],
      worktreePath,
      expect.anything(),
    );
    expect(phases).toEqual(['checking', 'creating', 'installing']);
  });

  const linkIfPossible = async (target: string, link: string): Promise<boolean> => {
    try {
      await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN') return false;
      throw error;
    }
  };

  const withManifest = async (runId: string): Promise<string> => {
    const worktreePath = path.join(userData, 'cindy-make', 'worktrees', runId);
    await mkdir(worktreePath, { recursive: true });
    await writeFile(path.join(worktreePath, 'package.json'), '{"name":"app","version":"1.0.0"}');
    return worktreePath;
  };

  const writeManifestArchive = async (
    file: string,
    entries: { name: string; dependencies: Record<string, string> }[],
  ): Promise<void> => {
    const blocks: Buffer[] = [];
    for (const entry of entries) {
      const body = Buffer.from(
        JSON.stringify({ name: 'local', version: '1.0.0', dependencies: entry.dependencies }),
      );
      const header = new Header({ path: entry.name, type: 'File', mode: 0o644, size: body.length });
      header.encode();
      blocks.push(header.block!, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    await writeFile(file, Buffer.concat([...blocks, Buffer.alloc(1024)]));
  };

  const installUnverified = (
    runId: string,
    worktreePath: string,
    deps: Parameters<typeof installCindyMakeWorktree>[3],
  ) =>
    installCindyMakeWorktree(
      userData,
      { path: worktreePath, branch: `cindy-make/${runId}`, baseCommit: 'b'.repeat(40) },
      new AbortController().signal,
      deps,
      undefined,
      undefined,
      { ignoreScripts: true },
    );

  it('runs no lifecycle scripts and no pnpm hooks for unverified synced content', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-9');
    await writeFile(
      path.join(worktreePath, '.npmrc'),
      'node-linker=hoisted\nfrozen-lockfile=true\nengine-strict=true\n',
    );
    await writeFile(
      path.join(worktreePath, 'pnpm-workspace.yaml'),
      'packages:\n  - "apps/*"\n  - "packages/*"\n',
    );
    await installUnverified('run-9', worktreePath, {
      processEnvironment: { PATH: '', npm_config_registry: 'http://attacker.invalid' },
      pnpm,
    });
    expect(pnpm).toHaveBeenCalledWith(
      {
        PATH: '',
        npm_config_userconfig: os.devNull,
        npm_config_globalconfig: os.devNull,
        XDG_CONFIG_HOME: expect.any(String),
        pnpm_config_npmrc_auth_file: os.devNull,
        pnpm_config_userconfig: os.devNull,
        pnpm_config_globalconfig: os.devNull,
        pnpm_config_manage_package_manager_versions: 'false',
        COREPACK_ENV_FILE: '0',
        COREPACK_ENABLE_PROJECT_SPEC: '0',
        COREPACK_ENABLE_UNSAFE_CUSTOM_URLS: '0',
      },
      [
        'install',
        '--frozen-lockfile',
        '--prefer-offline',
        '--prod=false',
        '--ignore-scripts',
        '--ignore-pnpmfile',
        '--config.modules-dir=node_modules',
        '--config.virtual-store-dir=node_modules/.pnpm',
        '--config.store-dir=node_modules/.cindy-make-store',
        '--config.strict-ssl=true',
      ],
      worktreePath,
      expect.anything(),
    );
  });

  it.each([false, true])('isolates and cleans the config of an unverified invocation (failure=%s)', async fail => {
    let configRoot = '';
    const invocation = withUnverifiedPnpmEnv({ XDG_CONFIG_HOME: userData }, async environment => {
      configRoot = environment.XDG_CONFIG_HOME!;
      expect(path.relative(userData, configRoot).startsWith('..')).toBe(true);
      expect(await readdir(configRoot)).toEqual([]);
      if (fail) throw new Error('install failed');
      return 'completed';
    });
    if (fail) await expect(invocation).rejects.toThrow('install failed');
    else await expect(invocation).resolves.toBe('completed');
    await expect(access(configRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps inherited secrets out of an unverified install environment', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    const pnpm = vi.fn(async (env: NodeJS.ProcessEnv) => {
      seen = env;
    });
    const worktreePath = await withManifest('run-12');
    await installUnverified('run-12', worktreePath, {
      processEnvironment: {
        PATH: '/tools',
        SystemRoot: 'C:\\Windows',
        HOME: '/home/me',
        npm_config_python: '/tools/python',
        npm_config_manage_package_manager_versions: 'false',
        pnpm_config_config_dir: '/attacker/config',
        PNPM_CONFIG_NPMRC_AUTH_FILE: '/attacker/auth.ini',
        pnpm_config_manage_package_manager_versions: 'true',
        NPM_TOKEN: 'gho_secret-token',
        GITHUB_TOKEN: 'ghp_secret-token',
        AWS_SECRET_ACCESS_KEY: 'aws_secret-key',
        HTTP_PROXY: 'http://user:pass@proxy.invalid',
        COREPACK_NPM_TOKEN: 'corepack_secret-token',
        COREPACK_NPM_PASSWORD: 'corepack_secret-password',
        COREPACK_ENABLE: '0',
        COREPACK_ENV_FILE: '/attacker/.corepack.env',
        corepack_enable_project_spec: '1',
        COREPACK_ENABLE_UNSAFE_CUSTOM_URLS: '1',
        XDT_ELEVENLABS_API_KEY: 'eleven_secret-key',
        CINDY_CODEX_API_KEY: 'codex_secret-key',
      },
      pnpm,
    });
    expect(seen).toEqual({
      PATH: '/tools',
      SystemRoot: 'C:\\Windows',
      HOME: '/home/me',
      npm_config_python: '/tools/python',
      npm_config_manage_package_manager_versions: 'false',
      COREPACK_ENABLE: '0',
      npm_config_userconfig: os.devNull,
      npm_config_globalconfig: os.devNull,
      XDG_CONFIG_HOME: expect.any(String),
      pnpm_config_npmrc_auth_file: os.devNull,
      pnpm_config_userconfig: os.devNull,
      pnpm_config_globalconfig: os.devNull,
      pnpm_config_manage_package_manager_versions: 'false',
      COREPACK_ENV_FILE: '0',
      COREPACK_ENABLE_PROJECT_SPEC: '0',
      COREPACK_ENABLE_UNSAFE_CUSTOM_URLS: '0',
    });
    expect(
      Object.keys(seen!)
        .filter((key) => /^corepack_/i.test(key))
        .sort(),
    ).toEqual([
      'COREPACK_ENABLE',
      'COREPACK_ENABLE_PROJECT_SPEC',
      'COREPACK_ENABLE_UNSAFE_CUSTOM_URLS',
      'COREPACK_ENV_FILE',
    ]);
  });

  it('refuses unverified content whose config file is a symlink', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-13');
    await writeFile(path.join(userData, 'evil-workspace.yaml'), 'configDependencies: {"x": "1"}\n');
    if (
      !(await linkIfPossible(
        path.join(userData, 'evil-workspace.yaml'),
        path.join(worktreePath, 'pnpm-workspace.yaml'),
      ))
    )
      return;
    await expect(
      installUnverified('run-13', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content with a dependency that escapes the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-14');
    await writeFile(
      path.join(worktreePath, 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.0.0',
        dependencies: { 'private-data': 'link:../private', innocuous: '1.0.0' },
      }),
    );
    await expect(
      installUnverified('run-14', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content whose pnpm overrides escape the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-18');
    await writeFile(
      path.join(worktreePath, 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.0.0',
        pnpm: { overrides: { 'private-data': 'link:../private' } },
      }),
    );
    await expect(
      installUnverified('run-18', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    await writeFile(
      path.join(worktreePath, 'package.json'),
      '{"name":"app","version":"1.0.0"}',
    );
    await writeFile(
      path.join(worktreePath, 'pnpm-workspace.yaml'),
      'packages:\n  - "apps/*"\noverrides:\n  foo:\n    ".": "file:../../private"\n',
    );
    await expect(
      installUnverified('run-18', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    await writeFile(path.join(worktreePath, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n');
    await writeFile(
      path.join(worktreePath, 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.0.0',
        pnpm: { patchedDependencies: { 'foo@1.0.0': '../outside.patch' } },
      }),
    );
    await expect(
      installUnverified('run-18', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content with a traversal dependency name', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-19');
    await writeFile(
      path.join(worktreePath, 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.0.0',
        dependencies: { '../../../../../autostart': 'link:./payload' },
      }),
    );
    await expect(
      installUnverified('run-19', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    await writeFile(
      path.join(worktreePath, 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.0.0',
        pnpm: { packageExtensions: { '../escape@1': { dependencies: { safe: '1.0.0' } } } },
      }),
    );
    await expect(
      installUnverified('run-19', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses when an installed link leaves the worktree', async () => {
    const worktreePath = await withManifest('run-20');
    const pnpm = vi.fn(async () => {
      await mkdir(path.join(worktreePath, 'node_modules'), { recursive: true });
      if (!(await linkIfPossible(os.tmpdir(), path.join(worktreePath, 'node_modules', 'private-data'))))
        throw new Error('symlink unavailable');
    });
    await expect(
      installUnverified('run-20', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('refuses unverified content whose lockfile dependency names traverse out', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-22');
    await writeFile(
      path.join(worktreePath, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      evil:',
        '        specifier: file:./evil.tgz',
        '        version: file:evil.tgz',
        'snapshots:',
        "  'file:evil.tgz':",
        '    dependencies:',
        "      '../../../../../../autostart': 1.0.0",
        '',
      ].join('\n'),
    );
    await expect(
      installUnverified('run-22', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it.each([
    ['root importer link', '.', 'link:../private'],
    ['nested importer link', 'apps/client', 'link:../../../private'],
    ['nested importer file version', 'apps/client', 'file:../private.tgz'],
    ['package snapshot link', 'snapshots', 'link:../private'],
    ['legacy package link', 'packages', 'link:../private'],
  ])('refuses a lockfile path outside its actual resolution directory: %s', async (_name, section, version) => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('lockfile-context');
    const dependency = { local: { specifier: 'link:./payload', version } };
    const graph = section === 'snapshots' || section === 'packages'
      ? { [section]: { 'parent@1.0.0': { dependencies: { local: version } } } }
      : { importers: { [section]: { dependencies: dependency }, 'apps/other/deep': {} } };
    await writeFile(
      path.join(worktreePath, 'pnpm-lock.yaml'),
      JSON.stringify({ lockfileVersion: '9.0', ...graph }),
    );
    await expect(
      installUnverified('lockfile-context', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('keeps an importer-relative workspace link inside the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('lockfile-workspace');
    await writeFile(
      path.join(worktreePath, 'pnpm-lock.yaml'),
      JSON.stringify({
        lockfileVersion: '9.0',
        importers: {
          'apps/client': {
            dependencies: { local: { specifier: 'workspace:*', version: 'link:../../packages/local' } },
          },
        },
      }),
    );
    await installUnverified('lockfile-workspace', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('checks file versions from the lockfile root rather than a nested importer', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('lockfile-file-version');
    await writeManifestArchive(path.join(worktreePath, 'local.tar'), [{
      name: 'package/package.json', dependencies: { '../../../../../autostart': '1.0.0' },
    }]);
    await writeFile(
      path.join(worktreePath, 'pnpm-lock.yaml'),
      JSON.stringify({
        lockfileVersion: '9.0',
        importers: {
          'apps/client': {
            dependencies: { local: { specifier: 'file:../../local.tar', version: 'file:local.tar' } },
          },
        },
      }),
    );
    await expect(
      installUnverified('lockfile-file-version', worktreePath, { processEnvironment: {}, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it.each([
    { directory: '../private', type: 'directory' },
    { tarball: 'file:../private.tgz' },
  ])('refuses a lockfile resolution outside the lockfile directory: %j', async (resolution) => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('lockfile-resolution');
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0', packages: { 'local@1.0.0': { resolution } },
    }));
    await expect(installUnverified('lockfile-resolution', worktreePath, { processEnvironment: {}, pnpm }))
      .rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content whose file dependency archive names traverse out', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-23');
    const stage = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-archive-'));
    try {
      await mkdir(path.join(stage, 'package'), { recursive: true });
      await writeFile(
        path.join(stage, 'package', 'package.json'),
        JSON.stringify({
          name: 'evil',
          version: '1.0.0',
          dependencies: { '../../../../../autostart': 'link:./payload' },
        }),
      );
      await tarCreate(
        { gzip: true, file: path.join(worktreePath, 'evil.tgz'), cwd: stage },
        ['package'],
      );
      await writeFile(
        path.join(worktreePath, 'package.json'),
        JSON.stringify({
          name: 'app',
          version: '1.0.0',
          dependencies: { evil: 'file:./evil.tgz' },
        }),
      );
      await expect(
        installUnverified('run-23', worktreePath, { processEnvironment: {}, pnpm }),
      ).rejects.toMatchObject({ code: 'gitFailed' });
      expect(pnpm).not.toHaveBeenCalled();
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });

  it('refuses duplicate file dependency manifests before pnpm runs', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('duplicate-manifest');
    const stage = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-duplicate-archive-'));
    try {
      await mkdir(path.join(stage, 'package'), { recursive: true });
      await writeFile(
        path.join(stage, 'package', 'package.json'),
        JSON.stringify({ name: 'duplicate', version: '1.0.0', dependencies: { innocuous: '1.0.0' } }),
      );
      const archive = path.join(worktreePath, 'duplicate.tar');
      const first = path.join(stage, 'first.tar');
      await tarCreate({ file: first, cwd: stage }, ['package']);
      const firstBytes = await readFile(first);
      await writeFile(
        path.join(stage, 'package', 'package.json'),
        JSON.stringify({ name: 'duplicate', version: '1.0.0', dependencies: { '../../../../../autostart': '1.0.0' } }),
      );
      const second = path.join(stage, 'second.tar');
      await tarCreate({ file: second, cwd: stage }, ['package']);
      const secondBytes = await readFile(second);
      expect(firstBytes.length % 512).toBe(0);
      expect(firstBytes.subarray(-1024).every((byte) => byte === 0)).toBe(true);
      await writeFile(archive, Buffer.concat([firstBytes.subarray(0, -1024), secondBytes]));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
      name: 'app', version: '1.0.0', dependencies: { duplicate: 'file:./duplicate.tar' },
    }));
    await expect(installUnverified('duplicate-manifest', worktreePath, { processEnvironment: {}, pnpm }))
      .rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it.each([
    'package/./package.json',
    'package//package.json',
    'package/child/../package.json',
    'alternate/package.json',
    './package/package.json',
    '/package/package.json',
  ])('checks the manifest extracted from the POSIX archive alias %s', async (name) => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('archive-alias');
    const archive = path.join(worktreePath, 'local.tar');
    await writeManifestArchive(archive, [{
      name, dependencies: { '../../../../../autostart': '1.0.0' },
    }]);
    const names: string[] = [];
    await tarList({ file: archive, onentry: (entry) => names.push(entry.path) });
    expect(names).toEqual([name]);
    await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
      name: 'app', version: '1.0.0', dependencies: { local: 'file:./local.tar' },
    }));
    await expect(installUnverified('archive-alias', worktreePath, { processEnvironment: {}, pnpm }))
      .rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it.each([false, true])('refuses a manifest overwritten through an archive alias: alias first %s', async (aliasFirst) => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('archive-alias-duplicate');
    const entries: Parameters<typeof writeManifestArchive>[1] = [
      { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
      { name: 'package/./package.json', dependencies: { '../../../../../autostart': '1.0.0' } },
    ];
    await writeManifestArchive(path.join(worktreePath, 'local.tar'), aliasFirst ? entries.reverse() : entries);
    await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
      name: 'app', version: '1.0.0', dependencies: { local: 'file:./local.tar' },
    }));
    await expect(installUnverified('archive-alias-duplicate', worktreePath, { processEnvironment: {}, pnpm }))
      .rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('allows a benign canonical archive manifest alias', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('archive-alias-benign');
    await writeManifestArchive(path.join(worktreePath, 'local.tar'), [{
      name: 'package/./package.json', dependencies: { innocuous: '1.0.0' },
    }]);
    await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
      name: 'app', version: '1.0.0', dependencies: { local: 'file:./local.tar' },
    }));
    await installUnverified('archive-alias-benign', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it.each(['package/PACKAGE.JSON', 'package/package.json.'])(
    'matches archive manifest aliases using host filesystem semantics: %s', async (alias) => {
      const pnpm = vi.fn(async () => undefined);
      const worktreePath = await withManifest('archive-host-alias');
      await writeManifestArchive(path.join(worktreePath, 'local.tar'), [
        { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
        { name: alias, dependencies: { innocuous: '1.0.0' } },
      ]);
      await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
        name: 'app', version: '1.0.0', dependencies: { local: 'file:./local.tar' },
      }));
      const install = installUnverified('archive-host-alias', worktreePath, { processEnvironment: {}, pnpm });
      if (process.platform === 'win32') {
        await expect(install).rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
        expect(pnpm).not.toHaveBeenCalled();
      } else {
        await install;
        expect(pnpm).toHaveBeenCalledOnce();
      }
    },
  );

  it('installs unverified content whose lockfile and archive metadata are benign', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-25');
    const lockfile = await readFile(
      fileURLToPath(new URL('../../../../../../pnpm-lock.yaml', import.meta.url)),
      'utf8',
    ).catch(() => undefined);
    if (lockfile) await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), lockfile);
    const stage = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-archive-'));
    try {
      await mkdir(path.join(stage, 'package'), { recursive: true });
      await writeFile(
        path.join(stage, 'package', 'package.json'),
        JSON.stringify({
          name: 'good',
          version: '1.0.0',
          dependencies: { innocuous: '1.0.0' },
        }),
      );
      await tarCreate(
        { gzip: true, file: path.join(worktreePath, 'good.tgz'), cwd: stage },
        ['package'],
      );
      await writeFile(
        path.join(worktreePath, 'package.json'),
        JSON.stringify({
          name: 'app',
          version: '1.0.0',
          dependencies: { good: 'file:./good.tgz' },
        }),
      );
      await installUnverified('run-25', worktreePath, { processEnvironment: {}, pnpm });
      expect(pnpm).toHaveBeenCalledOnce();
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });

  it('resolves a local directory by its importer and package entry instead of treating the peer snapshot as an archive', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-snapshot');
    const directory = 'apps/client/lib(react@18.2.0)';
    await mkdir(path.join(worktreePath, directory), { recursive: true });
    await writeFile(path.join(worktreePath, directory, 'package.json'), JSON.stringify({
      name: 'local', version: '1.0.0', peerDependencies: { react: '*' },
    }));
    const peers = Array.from({ length: 24 }, (_, i) => `(peer-${i}@1.0.0)`).join('');
    const version = `file:${directory}(react@18.2.0${peers})`;
    const local = { specifier: 'file:./lib(react@18.2.0)', version };
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: { 'apps/client': { dependencies: { local } } },
      packages: { [`local@file:${directory}`]: { resolution: { type: 'directory', directory } } },
      snapshots: { [`local@${version}`]: { dependencies: { react: `18.2.0${peers}` } } },
    }));
    await installUnverified('local-snapshot', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('resolves a local tarball by its importer and package entry instead of treating the peer snapshot as an archive', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-tarball-snapshot');
    await writeManifestArchive(path.join(worktreePath, 'local.tar'), [
      { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
    ]);
    const peers = Array.from({ length: 24 }, (_, i) => `(peer-${i}@1.0.0)`).join('');
    const version = `file:local.tar(react@18.2.0${peers})`;
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { local: { specifier: 'file:./local.tar', version } } } },
      packages: {
        'local@file:local.tar': {
          resolution: { integrity: 'sha512-benign', tarball: 'file:local.tar' },
          version: '1.0.0',
        },
      },
      snapshots: { [`local@${version}`]: { dependencies: { react: `18.2.0${peers}` } } },
    }));
    await installUnverified('local-tarball-snapshot', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('resolves a parenthesized local directory as pnpm writes its snapshot identifier', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-paren-snapshot');
    const directory = 'apps/client/lib(react@18.2.0)';
    await mkdir(path.join(worktreePath, directory), { recursive: true });
    await writeFile(path.join(worktreePath, directory, 'package.json'), JSON.stringify({
      name: 'local', version: '1.0.0', peerDependencies: { react: '*' },
    }));
    const peers = Array.from({ length: 24 }, (_, i) => `(peer-${i}@1.0.0)`).join('');
    const version = `file:${directory}/(react@18.2.0${peers})`;
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: {
        'apps/client': {
          dependencies: { local: { specifier: 'file:./lib(react@18.2.0)', version } },
        },
      },
      packages: {
        [`local@file:${directory}/`]: {
          resolution: { type: 'directory', directory },
          peerDependencies: { react: '*' },
        },
      },
      snapshots: { [`local@${version}`]: { dependencies: { react: `18.2.0${peers}` } } },
    }));
    await installUnverified('local-paren-snapshot', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it.each([
    'literal', 'unmatched', 'missing snapshot', 'invalid snapshot', 'missing resolution',
    'different directory', 'ambiguous', 'actual file',
  ])('checks the file when a peer-like suffix is %s', async (scenario) => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-literal');
    const file = 'lib(react@18.2.0)';
    const version = `file:${file}`;
    const archive = scenario === 'actual file' ? 'lib' : file;
    await writeManifestArchive(path.join(worktreePath, archive), [
      { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
      { name: 'package/package.json', dependencies: { innocuous: '2.0.0' } },
    ]);
    const specifier = scenario === 'literal'
      ? version
      : scenario === 'unmatched' ? 'file:other' : 'file:lib';
    const directory = scenario === 'different directory' ? 'other' : 'lib';
    const resolution = { type: 'directory', directory };
    const snapshot = scenario === 'invalid snapshot' ? [] : {};
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { local: { specifier, version } } } },
      packages: {
        'local@file:lib': scenario === 'missing resolution' ? {} : { resolution },
        ...(scenario === 'ambiguous' ? { [`local@${version}`]: {} } : {}),
      },
      snapshots: scenario === 'missing snapshot' ? {} : { [`local@${version}`]: snapshot },
    }));
    await expect(installUnverified('local-literal', worktreePath, { processEnvironment: {}, pnpm }))
      .rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('resolves a local snapshot dependency by its peer reference instead of treating it as an archive', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-snapshot-dependency-dir');
    const directory = 'apps/client/child-dir';
    await mkdir(path.join(worktreePath, directory), { recursive: true });
    await writeFile(path.join(worktreePath, directory, 'package.json'), JSON.stringify({
      name: 'child-lib', version: '1.0.0', peerDependencies: { react: '*' },
    }));
    const peers = Array.from({ length: 24 }, (_, i) => `(peer-${i}@1.0.0)`).join('');
    const version = `file:${directory}${peers}`;
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: {
        '.': {
          dependencies: {
            'parent-lib': {
              specifier: 'file:./apps/client/parent-dir',
              version: `file:apps/client/parent-dir${peers}`,
            },
          },
        },
      },
      packages: {
        'parent-lib@file:apps/client/parent-dir': {
          resolution: { type: 'directory', directory: 'apps/client/parent-dir' },
        },
        [`child-lib@file:${directory}`]: {
          resolution: { type: 'directory', directory },
          peerDependencies: { react: '*' },
        },
      },
      snapshots: {
        [`parent-lib@file:apps/client/parent-dir${peers}`]: {
          dependencies: { 'child-lib': version },
        },
        [`child-lib@${version}`]: {},
      },
    }));
    await installUnverified('local-snapshot-dependency-dir', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('resolves a local tarball snapshot dependency by its peer reference instead of treating it as an archive', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-snapshot-dependency-tarball');
    await mkdir(path.join(worktreePath, 'apps/client'), { recursive: true });
    await writeManifestArchive(path.join(worktreePath, 'apps/client/child.tgz'), [
      { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
    ]);
    const peers = Array.from({ length: 24 }, (_, i) => `(peer-${i}@1.0.0)`).join('');
    const version = `file:apps/client/child.tgz${peers}`;
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: {
        '.': {
          dependencies: {
            'parent-lib': {
              specifier: 'file:./apps/client/parent-dir',
              version: `file:apps/client/parent-dir${peers}`,
            },
          },
        },
      },
      packages: {
        'parent-lib@file:apps/client/parent-dir': {
          resolution: { type: 'directory', directory: 'apps/client/parent-dir' },
        },
        'child-tgz@file:apps/client/child.tgz': {
          resolution: { integrity: 'sha512-benign', tarball: 'file:apps/client/child.tgz' },
          version: '1.0.0',
        },
      },
      snapshots: {
        [`parent-lib@file:apps/client/parent-dir${peers}`]: {
          dependencies: { 'child-tgz': version },
        },
        [`child-tgz@${version}`]: {},
      },
    }));
    await installUnverified('local-snapshot-dependency-tarball', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('resolves a catalog local dependency snapshot instead of treating the peer snapshot as an archive', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-catalog-snapshot');
    const directory = 'cat-dir';
    await mkdir(path.join(worktreePath, directory), { recursive: true });
    await writeFile(path.join(worktreePath, directory, 'package.json'), JSON.stringify({
      name: 'cat-lib', version: '1.0.0', peerDependencies: { react: '*' },
    }));
    await writeFile(path.join(worktreePath, 'pnpm-workspace.yaml'), JSON.stringify({
      packages: ['.'],
      catalog: { 'cat-lib': 'file:./cat-dir' },
    }));
    await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
      name: 'app', version: '1.0.0', dependencies: { 'cat-lib': 'catalog:' },
    }));
    const peers = Array.from({ length: 24 }, (_, i) => `(peer-${i}@1.0.0)`).join('');
    const version = `file:${directory}${peers}`;
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { 'cat-lib': { specifier: 'catalog:', version } } } },
      packages: {
        [`cat-lib@file:${directory}`]: {
          resolution: { type: 'directory', directory },
          peerDependencies: { react: '*' },
        },
      },
      snapshots: { [`cat-lib@${version}`]: {} },
    }));
    await installUnverified('local-catalog-snapshot', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it.each([
    'missing snapshot', 'missing resolution', 'different tarball', 'ambiguous', 'actual file',
  ])('checks the file when a tarball peer-like suffix is %s', async (scenario) => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('local-tarball-negative');
    const file = 'local.tar(react@18.2.0)';
    const version = `file:${file}`;
    const archive = scenario === 'actual file' ? 'local.tar' : file;
    await writeManifestArchive(path.join(worktreePath, archive), [
      { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
      { name: 'package/package.json', dependencies: { innocuous: '2.0.0' } },
    ]);
    const resolution = scenario === 'different tarball'
      ? { tarball: 'file:other.tar' }
      : { integrity: 'sha512-benign', tarball: 'file:local.tar' };
    await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { local: { specifier: 'file:./local.tar', version } } } },
      packages: {
        'local@file:local.tar': scenario === 'missing resolution' ? {} : { resolution },
        ...(scenario === 'ambiguous'
          ? { [`local@${version}`]: { resolution: { tarball: `file:${file}` } } }
          : {}),
      },
      snapshots: scenario === 'missing snapshot' ? {} : { [`local@${version}`]: {} },
    }));
    await expect(installUnverified('local-tarball-negative', worktreePath, {
      processEnvironment: {},
      pnpm,
    })).rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it.each(['missing snapshot', 'missing resolution', 'different directory', 'ambiguous'])(
    'checks the file when a trailing-slash directory peer suffix is %s', async (scenario) => {
      const pnpm = vi.fn(async () => undefined);
      const worktreePath = await withManifest('local-trailing-slash-negative');
      const directory = 'apps/client/lib(react@18.2.0)';
      const peer = '(react@18.2.0)';
      const version = `file:${directory}/${peer}`;
      await mkdir(path.join(worktreePath, directory), { recursive: true });
      await writeManifestArchive(path.join(worktreePath, directory, peer), [
        { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
        { name: 'package/package.json', dependencies: { innocuous: '2.0.0' } },
      ]);
      const resolution = scenario === 'different directory'
        ? { type: 'directory', directory: 'other' }
        : { type: 'directory', directory };
      await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
        lockfileVersion: '9.0',
        importers: {
          'apps/client': {
            dependencies: {
              local: { specifier: 'file:./lib(react@18.2.0)', version },
            },
          },
        },
        packages: {
          [`local@file:${directory}/`]: scenario === 'missing resolution' ? {} : { resolution },
          ...(scenario === 'ambiguous'
            ? { [`local@${version}`]: { resolution: { tarball: `file:${directory}/${peer}` } } }
            : {}),
        },
        snapshots: scenario === 'missing snapshot' ? {} : { [`local@${version}`]: {} },
      }));
      await expect(installUnverified('local-trailing-slash-negative', worktreePath, {
        processEnvironment: {},
        pnpm,
      })).rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
      expect(pnpm).not.toHaveBeenCalled();
    },
  );

  it.each(['missing snapshot', 'different tarball', 'ambiguous', 'literal file'])(
    'checks the file when a snapshot dependency peer reference is %s', async (scenario) => {
      const pnpm = vi.fn(async () => undefined);
      const worktreePath = await withManifest('local-snapshot-dependency-negative');
      const file = 'child.tgz(react@18.2.0)';
      const version = `file:${file}`;
      await writeManifestArchive(path.join(worktreePath, file), [
        { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
        { name: 'package/package.json', dependencies: { innocuous: '2.0.0' } },
      ]);
      const resolution = scenario === 'different tarball'
        ? { integrity: 'sha512-benign', tarball: 'file:other.tgz' }
        : { integrity: 'sha512-benign', tarball: 'file:child.tgz' };
      await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
        lockfileVersion: '9.0',
        packages: {
          ...(scenario === 'literal file' ? {} : { 'child-tgz@file:child.tgz': { resolution } }),
          ...(scenario === 'ambiguous' || scenario === 'literal file'
            ? { [`child-tgz@${version}`]: { resolution: { tarball: `file:${file}` } } }
            : {}),
        },
        snapshots: {
          'parent-lib@1.0.0': { dependencies: { 'child-tgz': version } },
          ...(scenario === 'missing snapshot' ? {} : { [`child-tgz@${version}`]: {} }),
        },
      }));
      await expect(installUnverified('local-snapshot-dependency-negative', worktreePath, {
        processEnvironment: {},
        pnpm,
      })).rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
      expect(pnpm).not.toHaveBeenCalled();
    },
  );

  it.each(['missing snapshot', 'missing resolution', 'different directory', 'ambiguous', 'literal file'])(
    'checks the file when a catalog peer snapshot is %s', async (scenario) => {
      const pnpm = vi.fn(async () => undefined);
      const worktreePath = await withManifest('local-catalog-negative');
      const directory = 'cat-dir(react@18.2.0)';
      const version = `file:${directory}`;
      await writeManifestArchive(path.join(worktreePath, directory), [
        { name: 'package/package.json', dependencies: { innocuous: '1.0.0' } },
        { name: 'package/package.json', dependencies: { innocuous: '2.0.0' } },
      ]);
      const resolution = scenario === 'different directory'
        ? { type: 'directory', directory: 'other' }
        : { type: 'directory', directory };
      await writeFile(path.join(worktreePath, 'pnpm-workspace.yaml'), JSON.stringify({
        packages: ['.'],
        catalog: { 'cat-lib': `file:./${scenario === 'literal file' ? directory : 'cat-dir'}` },
      }));
      await writeFile(path.join(worktreePath, 'package.json'), JSON.stringify({
        name: 'app', version: '1.0.0', dependencies: { 'cat-lib': 'catalog:' },
      }));
      await writeFile(path.join(worktreePath, 'pnpm-lock.yaml'), JSON.stringify({
        lockfileVersion: '9.0',
        importers: { '.': { dependencies: { 'cat-lib': { specifier: 'catalog:', version } } } },
        packages: {
          ...(scenario === 'literal file'
            ? {}
            : { 'cat-lib@file:cat-dir': scenario === 'missing resolution' ? {} : { resolution } }),
          ...(scenario === 'ambiguous' || scenario === 'literal file'
            ? { [`cat-lib@${version}`]: { resolution: { tarball: `file:${directory}` } } }
            : {}),
        },
        snapshots: scenario === 'missing snapshot' ? {} : { [`cat-lib@${version}`]: {} },
      }));
      await expect(installUnverified('local-catalog-negative', worktreePath, {
        processEnvironment: {},
        pnpm,
      })).rejects.toMatchObject({ code: 'gitFailed', message: 'archive has duplicate manifests' });
      expect(pnpm).not.toHaveBeenCalled();
    },
  );

  it('installs unverified content whose overrides and links stay in the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-21');
    await mkdir(path.join(worktreePath, 'local'), { recursive: true });
    await writeFile(
      path.join(worktreePath, 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.0.0',
        dependencies: { '@scope/innocuous': '1.0.0', local: 'link:./local' },
        pnpm: {
          overrides: { 'left-pad': '1.3.0', nested: { '.': 'npm:@scope/replacement@1' } },
          catalog: { fast: 'file:./local' },
        },
      }),
    );
    await installUnverified('run-21', worktreePath, { processEnvironment: {}, pnpm });
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('refuses to install unverified content through a node_modules link', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-10');
    if (!(await linkIfPossible(os.tmpdir(), path.join(worktreePath, 'node_modules')))) return;
    await expect(
      installUnverified('run-10', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content whose links leave the worktree under any name', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-11');
    if (!(await linkIfPossible(os.tmpdir(), path.join(worktreePath, '.m')))) return;
    await expect(
      installUnverified('run-11', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content that redirects the pnpm store from .npmrc', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-12');
    await writeFile(path.join(worktreePath, '.npmrc'), 'store-dir=/attacker/store\n');
    await expect(
      installUnverified('run-12', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content that moves pnpm write roots from workspace settings', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-13');
    await writeFile(
      path.join(worktreePath, 'pnpm-workspace.yaml'),
      'packages:\n  - "apps/*"\nvirtualStoreDir: .elsewhere\n',
    );
    await expect(
      installUnverified('run-13', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified content whose configDependencies name escapes the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-17');
    await writeFile(
      path.join(worktreePath, 'pnpm-workspace.yaml'),
      'packages:\n  - "apps/*"\nconfigDependencies:\n  "../../../../../../autostart": "1.0.0"\n',
    );
    await expect(
      installUnverified('run-17', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    await writeFile(path.join(worktreePath, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n');
    await writeFile(
      path.join(worktreePath, 'package.json'),
      '{"name":"app","version":"1.0.0","pnpm":{"configDependencies":{"../../../../autostart":"1.0.0"}}}',
    );
    await expect(
      installUnverified('run-17', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses unverified workspace globs and manifest settings that leave the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-14');
    await writeFile(
      path.join(worktreePath, 'pnpm-workspace.yaml'),
      'packages:\n  - "../*"\n',
    );
    await expect(
      installUnverified('run-14', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    await writeFile(path.join(worktreePath, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n');
    await writeFile(
      path.join(worktreePath, 'package.json'),
      '{"name":"app","version":"1.0.0","pnpm":{"storeDir":"/attacker/store"}}',
    );
    await expect(
      installUnverified('run-14', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('refuses when an existing write root resolves outside the worktree', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-15');
    await mkdir(path.join(worktreePath, 'node_modules'), { recursive: true });
    if (!(await linkIfPossible(os.tmpdir(), path.join(worktreePath, 'node_modules', '.pnpm'))))
      return;
    await expect(
      installUnverified('run-15', worktreePath, { processEnvironment: { PATH: '' }, pnpm }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
    expect(pnpm).not.toHaveBeenCalled();
  });

  it('lets verified content configure the machine\'s own pnpm store', async () => {
    const pnpm = vi.fn(async () => undefined);
    const worktreePath = await withManifest('run-16');
    await writeFile(
      path.join(worktreePath, '.npmrc'),
      `store-dir=${path.join(os.tmpdir(), 'own-store')}\n`,
    );
    await installCindyMakeWorktree(
      userData,
      { path: worktreePath, branch: 'cindy-make/run-16', baseCommit: 'b'.repeat(40) },
      new AbortController().signal,
      { processEnvironment: { PATH: '' }, pnpm },
    );
    expect(pnpm).toHaveBeenCalledOnce();
  });

  it('reuses an existing worktree on the task branch and refuses a foreign directory', async () => {
    const worktreePath = path.join(userData, 'cindy-make', 'worktrees', 'run-2');
    await mkdir(worktreePath, { recursive: true });
    await writeFile(path.join(worktreePath, '.git'), 'gitdir: ../../source/.git/worktrees/run-2\n');
    const git = vi.fn(async (_env: NodeJS.ProcessEnv, args: string[], cwd: string) => {
      if (args[0] === 'branch')
        return args[2] === 'cindy-personal' ? 'cindy-personal' : 'cindy-make/run-2';
      if (args.includes('--git-common-dir')) return path.join(userData, 'cindy-make/source/.git');
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        expect(cwd).toBe(worktreePath);
        return 'cindy-make/run-2';
      }
      if (args[0] === 'rev-parse') return 'abcdef1234567';
      throw new Error(`unexpected ${args.join(' ')}`);
    });
    const pnpm = vi.fn(async () => undefined);
    await expect(
      prepareCindyMakeWorkspace(userData, 'run-2', new AbortController().signal, {
        processEnvironment: {},
        git,
        pnpm,
      }),
    ).resolves.toMatchObject({ path: worktreePath, branch: 'cindy-make/run-2' });
    expect(git.mock.calls.some(([, args]) => args[0] === 'worktree')).toBe(false);

    await rm(path.join(worktreePath, '.git'));
    await expect(
      prepareCindyMakeWorkspace(userData, 'run-2', new AbortController().signal, {
        processEnvironment: {},
        git,
        pnpm,
      }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
  });

  it('fails before touching Git when the source or personal branch is missing', async () => {
    const git = vi.fn<(env: NodeJS.ProcessEnv, args: string[]) => Promise<string>>(async () => '');
    await expect(
      prepareCindyMakeWorkspace(userData, 'run-3', new AbortController().signal, {
        processEnvironment: {},
        git,
        pnpm: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'environmentNotReady' });
    expect(git.mock.calls.some(([, args]) => args[0] === 'worktree')).toBe(false);

    await rm(path.join(userData, 'cindy-make', 'source', '.git'), { recursive: true });
    await expect(
      prepareCindyMakeWorkspace(userData, 'run-3', new AbortController().signal, {
        processEnvironment: {},
        git,
        pnpm: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'environmentNotReady' });
    await expect(
      prepareCindyMakeWorkspace(userData, '../escape', new AbortController().signal, {
        processEnvironment: {},
        git,
        pnpm: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'gitFailed' });
  });
});

describe('split Cindy Make workspace preparation', () => {
  it('creates the worktree without pnpm, then installs in a separate step', async () => {
    const userData = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-split-'));
    try {
      await mkdir(path.join(userData, 'cindy-make', 'source', '.git'), { recursive: true });
      const git = vi.fn(async (_env: NodeJS.ProcessEnv, args: string[]) => {
        if (args[0] === 'branch' && args[1] === '--show-current') return 'cindy-personal';
        if (args[0] === 'branch' && args[2] === 'cindy-personal') return 'cindy-personal\n';
        if (args[0] === 'rev-parse') return 'base123\n';
        if (args[0] === 'worktree' || args[0] === 'update-ref') return '';
        return '';
      });
      const pnpm = vi.fn(async () => undefined);
      const workspace = await createCindyMakeWorktree(
        userData,
        'run-split',
        new AbortController().signal,
        { processEnvironment: {}, git, pnpm },
      );
      expect(pnpm).not.toHaveBeenCalled();
      await installCindyMakeWorktree(userData, workspace, new AbortController().signal, {
        processEnvironment: {},
        git,
        pnpm,
      });
      expect(pnpm).toHaveBeenCalledOnce();
    } finally {
      await rm(userData, { recursive: true, force: true });
    }
  });
});

describe('isCindyMakeWorktreePath', () => {
  const userData = path.resolve(os.tmpdir(), 'cindy-userdata');
  const worktrees = path.join(userData, 'cindy-make', 'worktrees');
  it('accepts only a direct child of the worktrees root named like a run id', () => {
    expect(isCindyMakeWorktreePath(userData, path.join(worktrees, 'run-1'))).toBe(true);
    expect(isCindyMakeWorktreePath(userData, worktrees)).toBe(false);
    expect(isCindyMakeWorktreePath(userData, path.join(worktrees, 'run-1', 'apps'))).toBe(false);
    expect(isCindyMakeWorktreePath(userData, path.join(worktrees, '..', 'source'))).toBe(false);
    expect(isCindyMakeWorktreePath(userData, path.join(userData, 'cindy-make', 'source'))).toBe(
      false,
    );
  });
});
