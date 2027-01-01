import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  listWorktreeSparseProfiles,
  resolveWorktreeSparseProfile,
  WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY,
} from '../sparseProfiles';
import { readAgentSparseProfiles } from '../agentSparseProfiles';
import { resolveHandoffBaseRepo, prepareTaskWorktree } from '../../maker-ipc/handoffWorktree';
import * as multibox from '../multibox';
import * as worktreeManager from '../WorktreeManager';
import { configureWorktreeManagerPorts } from '../WorktreeManagerPorts';
import { configureWorktreeStoreDbSync, configureWorktreeStorePorts } from '../worktreeStoreCore';
import { resetWorktreeConcurrencyForTest } from '../worktreeConcurrency';
import type { WorktreeMeta } from '../types';

let root = '';
let repoDir = '';
let outsideDir = '';
let worktreeMap: Record<string, WorktreeMeta> = {};
let pendingCleanups: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitOrNull(cwd: string, ...args: string[]): string | null {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  configureWorktreeStorePorts({
    getStore: () => ({
      get: () => worktreeMap,
      set: (_key, value) => {
        worktreeMap = { ...value };
      },
    }),
    getSnapshotStore: () => ({
      get: () => worktreeMap,
    }),
    getCleanupStore: () => ({
      get: () => pendingCleanups,
      set: (_key, value) => {
        pendingCleanups = [...value];
      },
    }),
    getOwnerStamp: () => ({ dataOwnerId: 'owner-sparse-test', ownerGeneration: 1 }),
  });
  configureWorktreeStoreDbSync(async () => {});
  configureWorktreeManagerPorts({
    withPrecreatedSessionOperationLock: (_sessionId, task) => task(),
    assertPrecreatedSessionNotCancelled: () => {},
    sealPrecreatedSessionCancellation: () => {},
    recycleManagedWorktree: async (_meta, opts) => {
      await opts.onRemoved?.();
      return { removed: true };
    },
  });

  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sparse-profiles-'));
  repoDir = path.join(root, 'repo');
  outsideDir = path.join(root, 'outside');
  await fs.mkdir(repoDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Cindy Test');
  git(repoDir, 'config', 'user.email', 'test@example.invalid');
  await fs.mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'assets', 'heavy'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'README.md'), 'root readme\n');
  await fs.writeFile(path.join(repoDir, 'docs', 'guide.md'), 'docs guide\n');
  await fs.writeFile(path.join(repoDir, 'scripts', 'build.mjs'), 'console.log(1);\n');
  await fs.writeFile(path.join(repoDir, 'assets', 'heavy', 'texture.bin'), 'binary-data\n');
  git(repoDir, 'add', '.');
  git(repoDir, '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');
});

beforeEach(async () => {
  worktreeMap = {};
  pendingCleanups = [];
  await fs.rm(path.join(repoDir, '.cindy'), { recursive: true, force: true });
  await fs.rm(path.join(repoDir, 'config'), { recursive: true, force: true });
  await fs.rm(path.join(repoDir, '.multibox.toml'), { force: true });
});

afterAll(async () => {
  resetWorktreeConcurrencyForTest();
  vi.unstubAllEnvs();
  if (root) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('worktree sparse profiles config resolution', () => {
  it('returns empty list when .cindy/worktree-profiles.json does not exist', async () => {
    expect(await listWorktreeSparseProfiles(repoDir)).toEqual({ profiles: [] });
    expect(await readAgentSparseProfiles(repoDir)).toEqual({ ok: true, profiles: [] });
  });

  it('supports profiles_file delegation, exclude_profiles, inline overrides, and skips disable mode', async () => {
    await fs.mkdir(path.join(repoDir, 'config'), { recursive: true });
    await fs.mkdir(path.join(repoDir, '.cindy'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'config', 'profiles.json'),
      JSON.stringify({
        schema_version: 1,
        profiles: {
          'docs-only': {
            summary: 'Documentation files',
            sparse_mode: 'cone',
            sparse_paths: ['docs', 'scripts'],
            lfs_include: [],
            lfs_exclude: ['*'],
          },
          heavy: {
            summary: 'Excluded full-like profile',
            sparse_mode: 'cone',
            sparse_paths: ['assets'],
          },
          full: {
            summary: 'Full workspace',
            sparse_mode: 'disable',
            sparse_paths: [],
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(repoDir, '.cindy', 'worktree-profiles.json'),
      JSON.stringify({
        schema_version: 1,
        profiles_file: 'config/profiles.json',
        exclude_profiles: ['heavy'],
        default_profile: 'docs-only',
        profiles: {
          'scripts-only': {
            label: 'Scripts',
            summary: 'Only build scripts',
            sparse_paths: ['scripts/'],
          },
        },
      }),
    );

    const listed = await listWorktreeSparseProfiles(repoDir);
    expect(listed).toEqual({
      defaultProfile: 'docs-only',
      profiles: [
        {
          id: 'docs-only',
          summary: 'Documentation files',
          pathCount: 2,
        },
        {
          id: 'scripts-only',
          label: 'Scripts',
          summary: 'Only build scripts',
          pathCount: 1,
        },
      ],
    });
    expect(await readAgentSparseProfiles(path.join(repoDir, 'docs'))).toMatchObject({
      ok: true, defaultProfile: 'docs-only',
      profiles: [
        { id: 'docs-only', sparsePaths: ['docs', 'scripts'], skipLfsSmudge: true },
        { id: 'scripts-only', sparsePaths: ['scripts'], skipLfsSmudge: false },
      ],
    });
    expect(await resolveHandoffBaseRepo(worktreeManager, undefined, repoDir, 'heavy')).toMatchObject({
      baseRepo: null, reason: 'invalid-sparse-profile',
    });
    expect(await resolveHandoffBaseRepo(worktreeManager, undefined, repoDir, 'docs-only')).toMatchObject({
      baseRepo: await fs.realpath(repoDir),
    });
    const resolved = await resolveWorktreeSparseProfile(repoDir, 'docs-only');
    expect(resolved?.sparsePaths).toEqual(['docs', 'scripts']);
    expect(resolved?.lfsExclude).toEqual(['*']);
    expect(await resolveWorktreeSparseProfile(repoDir, 'heavy')).toBeNull();
    expect(await resolveWorktreeSparseProfile(repoDir, 'full')).toBeNull();
  });

  it('rejects profiles_file path traversal and symlink escapes outside repository root', async () => {
    await fs.writeFile(
      path.join(outsideDir, 'escape.json'),
      JSON.stringify({
        profiles: {
          stolen: { sparse_mode: 'cone', sparse_paths: ['docs'] },
        },
      }),
    );
    await fs.mkdir(path.join(repoDir, '.cindy'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.cindy', 'worktree-profiles.json'),
      JSON.stringify({ profiles_file: '../outside/escape.json' }),
    );
    expect(await listWorktreeSparseProfiles(repoDir)).toEqual({ profiles: [] });

    await fs.symlink(path.join(outsideDir, 'escape.json'), path.join(repoDir, '.cindy', 'link.json'));
    await fs.writeFile(
      path.join(repoDir, '.cindy', 'worktree-profiles.json'),
      JSON.stringify({ profiles_file: '.cindy/link.json' }),
    );
    expect(await listWorktreeSparseProfiles(repoDir)).toEqual({ profiles: [] });
  });

  it('filters out profiles with unsafe sparse_paths or invalid profile ids', async () => {
    await fs.mkdir(path.join(repoDir, '.cindy'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.cindy', 'worktree-profiles.json'),
      JSON.stringify({
        profiles: {
          '-bad-id': { sparse_paths: ['docs'] },
          traversal: { sparse_paths: ['docs/../assets'] },
          flagPath: { sparse_paths: ['--all'] },
          gitDir: { sparse_paths: ['.git'] },
          valid: { sparse_paths: ['docs'] },
        },
      }),
    );
    const listed = await listWorktreeSparseProfiles(repoDir);
    expect(listed.profiles.map((p) => p.id)).toEqual(['valid']);
  });

  it('falls back to HEAD blobs when the base repository is a sparse checkout without .cindy materialized', async () => {
    const sparseRepo = path.join(root, 'sparse-primary');
    await fs.mkdir(path.join(sparseRepo, '.cindy'), { recursive: true });
    await fs.mkdir(path.join(sparseRepo, 'docs'), { recursive: true });
    await fs.mkdir(path.join(sparseRepo, 'scripts'), { recursive: true });
    git(sparseRepo, 'init', '-b', 'main');
    git(sparseRepo, 'config', 'user.name', 'Cindy Test');
    git(sparseRepo, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(sparseRepo, 'docs', 'guide.md'), 'docs\n');
    await fs.writeFile(
      path.join(sparseRepo, 'scripts', 'profiles.json'),
      JSON.stringify({
        schema_version: 1,
        profiles: {
          'docs-only': {
            summary: 'Docs only',
            sparse_mode: 'cone',
            sparse_paths: ['docs'],
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(sparseRepo, '.cindy', 'worktree-profiles.json'),
      JSON.stringify({
        schema_version: 1,
        profiles_file: 'scripts/profiles.json',
      }),
    );
    git(sparseRepo, 'add', '.');
    git(sparseRepo, 'commit', '-m', 'add sparse profiles');
    git(sparseRepo, 'sparse-checkout', 'set', '--cone', 'docs');

    expect(await exists(path.join(sparseRepo, '.cindy', 'worktree-profiles.json'))).toBe(false);
    expect(await exists(path.join(sparseRepo, 'scripts', 'profiles.json'))).toBe(false);

    const listed = await listWorktreeSparseProfiles(sparseRepo);
    expect(listed.profiles).toEqual([
      { id: 'docs-only', summary: 'Docs only', pathCount: 1 },
    ]);
  });
});

describe('WorktreeManager.createWorktree with sparseProfile', () => {
  it('creates a task tree from a discovered profile and keeps an omitted selection full', async () => {
    const agentRepo = path.join(root, 'agent-repo');
    git(root, 'clone', '--local', repoDir, agentRepo);
    await fs.mkdir(path.join(agentRepo, '.cindy'), { recursive: true });
    await fs.writeFile(path.join(agentRepo, '.cindy', 'worktree-profiles.json'), JSON.stringify({
      default_profile: 'docs', profiles: { docs: { sparse_paths: ['docs'] } },
    }));
    const caller = { workingDir: agentRepo, status: 'active', source: 'desktop' };
    const create = (sessionId: string, sparseProfile?: string) => prepareTaskWorktree({
      ...worktreeManager,
      suggestName: async () => sessionId,
      createWorktree: req => worktreeManager.createWorktree(req, { awaitFullCheckout: true }),
    }, { caller, sessionId, baseRef: 'main', sparseProfile });
    const info = await readAgentSparseProfiles(agentRepo);
    if (!info.ok || !info.defaultProfile) throw new Error('expected repository suggestion');
    expect(await create('missing', 'unknown')).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    expect(await exists(path.join(agentRepo, '.cindy-worktrees', 'missing'))).toBe(false);
    const sparse = await create('agent-docs', info.defaultProfile);
    const full = await create('agent-full');
    if (!sparse.ok || !full.ok) throw new Error('task creation failed');
    expect(sparse.meta.sparseProfile).toBe('docs');
    expect(await exists(path.join(sparse.meta.path, 'docs', 'guide.md'))).toBe(true);
    expect(await exists(path.join(sparse.meta.path, 'assets', 'heavy', 'texture.bin'))).toBe(false);
    expect(await create('agent-docs', 'docs')).toMatchObject({ ok: true, created: false });
    await fs.unlink(path.join(agentRepo, '.cindy', 'worktree-profiles.json'));
    expect(await create('agent-docs', 'docs')).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    expect(full.meta.sparseProfile).toBeUndefined();
    expect(await exists(path.join(full.meta.path, 'assets', 'heavy', 'texture.bin'))).toBe(true);
  });

  it('materializes only cone paths, isolates worktree config, skips multibox, and keeps sibling full worktrees clean', async () => {
    await fs.mkdir(path.join(repoDir, '.cindy'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.cindy', 'worktree-profiles.json'),
      JSON.stringify({
        schema_version: 1,
        profiles: {
          'docs-tools': {
            summary: 'Docs and scripts only',
            sparse_mode: 'cone',
            sparse_paths: ['docs', 'scripts'],
            lfs_include: [],
            lfs_exclude: ['*'],
          },
        },
      }),
    );
    await fs.writeFile(path.join(repoDir, '.multibox.toml'), 'enabled = true\n');
    const siblingPath = path.join(root, 'existing-sibling');
    git(repoDir, 'worktree', 'add', '--detach', siblingPath, 'main');
    git(repoDir, 'config', '--local', 'core.worktree', repoDir);
    const multiboxSpy = vi.spyOn(multibox, 'shouldUseMultibox');

    const created = await worktreeManager.createWorktree(
      {
        sessionId: 'sess-sparse-1',
        baseRepo: repoDir,
        name: 'sparse-docs',
        sourceBranch: 'main',
        sparseProfile: 'docs-tools',
      },
      { awaitFullCheckout: true },
    );

    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected ok');
    expect(created.meta.sparseProfile).toBe('docs-tools');
    expect(created.meta.multibox).toBeUndefined();
    expect(multiboxSpy).not.toHaveBeenCalled();

    const wtPath = created.meta.path;
    expect(await fs.realpath(git(wtPath, 'rev-parse', '--show-toplevel'))).toBe(await fs.realpath(wtPath));
    expect(await fs.realpath(git(siblingPath, 'rev-parse', '--show-toplevel'))).toBe(await fs.realpath(siblingPath));
    expect(gitOrNull(repoDir, 'config', '--local', '--get', 'core.worktree')).toBeNull();
    expect(git(repoDir, 'config', '--worktree', '--get', 'core.worktree')).toBe(repoDir);
    expect(await exists(path.join(wtPath, 'README.md'))).toBe(true);
    expect(await exists(path.join(wtPath, 'docs', 'guide.md'))).toBe(true);
    expect(await exists(path.join(wtPath, 'scripts', 'build.mjs'))).toBe(true);
    expect(await exists(path.join(wtPath, 'assets', 'heavy', 'texture.bin'))).toBe(false);

    expect(git(wtPath, 'status', '--porcelain')).toBe('');
    expect(git(wtPath, 'config', '--worktree', '--get', WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY)).toBe('docs-tools');
    expect(git(wtPath, 'config', '--worktree', '--get', 'lfs.fetchexclude')).toBe('*');
    expect(git(wtPath, 'config', '--worktree', '--get', 'lfs.fetchinclude')).toBe('');
    expect(gitOrNull(repoDir, 'config', '--get', 'core.sparseCheckout')).toBeNull();
    expect(gitOrNull(repoDir, 'config', '--get', 'lfs.fetchexclude')).toBeNull();

    multiboxSpy.mockResolvedValueOnce(false);
    const fullCreated = await worktreeManager.createWorktree(
      {
        sessionId: 'sess-full-1',
        baseRepo: repoDir,
        name: 'full-copy',
        sourceBranch: 'main',
      },
      { awaitFullCheckout: true },
    );
    expect(fullCreated.ok).toBe(true);
    if (!fullCreated.ok) throw new Error('expected full ok');
    expect(fullCreated.meta.sparseProfile).toBeUndefined();
    expect(await exists(path.join(fullCreated.meta.path, 'assets', 'heavy', 'texture.bin'))).toBe(true);
    expect(gitOrNull(fullCreated.meta.path, 'config', '--get', 'core.sparseCheckout')).toBeNull();

    multiboxSpy.mockRestore();
  });

  it.each(['profile', 'inherited'])('checks out long paths within the %s sparse scope', async (mode) => {
    const baseRepo = path.join(root, mode);
    git(root, 'clone', '--quiet', repoDir, baseRepo);
    const padding = 'x'.repeat(Math.max(1, 245 - path.join(baseRepo, 'docs', 'x', 'marker.txt').length));
    const marker = path.join('docs', padding, 'marker.txt');
    await fs.mkdir(path.join(baseRepo, 'docs', padding));
    await fs.writeFile(path.join(baseRepo, marker), 'long path');
    git(baseRepo, 'add', 'docs');
    git(baseRepo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'long path');
    if (mode === 'profile') {
      await fs.mkdir(path.join(baseRepo, '.cindy'));
      await fs.writeFile(path.join(baseRepo, '.cindy', 'worktree-profiles.json'), JSON.stringify({
        schema_version: 1,
        profiles: { docs: { sparse_paths: ['docs'] } },
      }));
    } else {
      git(baseRepo, 'sparse-checkout', 'set', '--cone', 'docs');
    }

    const created = await worktreeManager.createWorktree({
      sessionId: mode, baseRepo, name: 'long-sparse-path', sourceBranch: 'main',
      sparseProfile: mode === 'profile' ? 'docs' : undefined,
    });
    if (!created.ok) throw new Error(created.error.message);
    const wt = created.meta.path;
    expect(path.join(wt, marker).length).toBeGreaterThan(260);
    expect(await fs.readFile(path.join(wt, marker), 'utf8')).toBe('long path');
    expect(await exists(path.join(wt, 'scripts', 'build.mjs'))).toBe(false);
    expect(gitOrNull(wt, 'config', '--get', 'core.longpaths')).toBeNull();
    expect(gitOrNull(baseRepo, 'config', '--get', 'core.longpaths')).toBeNull();
  });

  it('rejects unknown sparseProfile cleanly without creating a worktree or branch', async () => {
    const failed = await worktreeManager.createWorktree(
      {
        sessionId: 'sess-sparse-missing',
        baseRepo: repoDir,
        name: 'missing-prof',
        sourceBranch: 'main',
        sparseProfile: 'does-not-exist',
      },
      { awaitFullCheckout: true },
    );
    expect(failed.ok).toBe(false);
    expect(gitOrNull(repoDir, 'rev-parse', '--verify', 'refs/heads/cindy/missing-prof')).toBeNull();
  });
});
