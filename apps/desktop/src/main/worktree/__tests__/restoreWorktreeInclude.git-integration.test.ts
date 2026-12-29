import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const binding = vi.hoisted(() => ({ worktreePath: '' }));
const warn = vi.hoisted(() => vi.fn());

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }),
  maskPath: (value: string) => value,
}));
vi.mock('../legacyRuntimeGuard', () => ({
  withLegacyWorktreeRuntimeGuard: <T>(task: (guardHeld: () => boolean) => Promise<T>) => task(() => true),
}));
vi.mock('../liveSessionRefs', async (original) => ({
  ...await original<typeof import('../liveSessionRefs')>(),
  loadLiveSessionPathKeys: async () => new Set<string>(),
}));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: async () => [{ workingDir: binding.worktreePath, worktreePath: binding.worktreePath }],
        }),
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    },
  }),
}));

import { commitVolatileAppSession } from '../../appSessionState';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { applyWorktreeIncludeFile } from '../includePatternsEngine';
import { recycleManagedWorktree } from '../managedRecycle';
import { restoreWorktreeForSession } from '../restore';
import type { WorktreeMeta } from '../types';
import * as store from '../worktreeStore';

const OWNER_ID = 'restore-include-owner';
const FAKE_ENV = 'APP_ENV=test\nFEATURE_FLAG=1\n';
let root = '';

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );
}

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-restore-include-')));
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  await fs.mkdir(path.join(root, 'user-data'));
  await fs.mkdir(path.join(root, 'app-data'));
  configureUserDataDir(path.join(root, 'user-data'));
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', OWNER_ID);
});

beforeEach(() => {
  warn.mockClear();
});

afterAll(async () => {
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

interface ArchivedWorktree {
  baseRepo: string;
  worktreePath: string;
  sessionId: string;
}

async function archiveWorktree(
  name: string,
  includeRules: string,
  prepare: (paths: { baseRepo: string; worktreePath: string }) => Promise<void> = async () => {},
): Promise<ArchivedWorktree> {
  const baseRepo = path.join(root, name, 'repo');
  await fs.mkdir(baseRepo, { recursive: true });
  git(baseRepo, 'init', '-b', 'main');
  await fs.writeFile(path.join(baseRepo, '.gitignore'), '.env\n.cindy-worktrees/\n');
  await fs.writeFile(path.join(baseRepo, '.worktreeinclude'), includeRules);
  git(baseRepo, 'add', '.');
  git(baseRepo, 'commit', '-m', 'init');
  await fs.writeFile(path.join(baseRepo, '.env'), FAKE_ENV);

  const worktreePath = path.join(baseRepo, '.cindy-worktrees', name);
  git(baseRepo, 'worktree', 'add', '-b', `cindy/${name}`, worktreePath, 'main');
  await applyWorktreeIncludeFile(baseRepo, worktreePath);
  expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe(FAKE_ENV);
  await fs.writeFile(path.join(worktreePath, 'draft.txt'), 'draft\n');
  await prepare({ baseRepo, worktreePath });

  const meta: WorktreeMeta = {
    sessionId: `${name}-session`,
    name,
    path: worktreePath,
    baseRepo,
    branch: `cindy/${name}`,
    sourceBranch: 'main',
    createdAt: new Date().toISOString(),
    generation: randomUUID(),
    ownerStamp: { dataOwnerId: OWNER_ID },
  };
  binding.worktreePath = worktreePath;
  await store.set(meta.sessionId, meta, undefined, { syncDb: false });
  expect(await recycleManagedWorktree(meta, { canRemove: async () => true })).toBe(true);
  await expect(fs.stat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
  return { baseRepo, worktreePath, sessionId: meta.sessionId };
}

async function readOrCode(file: string): Promise<string | undefined> {
  return fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => error.code);
}

async function expectRestored({ sessionId, worktreePath }: ArchivedWorktree): Promise<void> {
  expect(await restoreWorktreeForSession(sessionId)).toEqual({ ok: true, snapshotApplied: true });
  expect(await readOrCode(path.join(worktreePath, 'draft.txt'))).toBe('draft\n');
}

it('brings back files listed in .worktreeinclude when an archived worktree is restored', async () => {
  const archived = await archiveWorktree('include-task', '.env\n');
  expect(await readOrCode(path.join(archived.baseRepo, '.env'))).toBe(FAKE_ENV);

  await expectRestored(archived);

  expect(await readOrCode(path.join(archived.worktreePath, '.env'))).toBe(FAKE_ENV);
});

it('fills only missing files from the current project and keeps restored files untouched', async () => {
  const archived = await archiveWorktree('keep-existing', '.env\nlocal.json\n', async ({ worktreePath }) => {
    await fs.writeFile(path.join(worktreePath, 'local.json'), 'worktree\n');
  });
  await fs.writeFile(path.join(archived.baseRepo, '.env'), 'APP_ENV=current\n');
  await fs.writeFile(path.join(archived.baseRepo, 'local.json'), 'project\n');

  await expectRestored(archived);

  expect(await readOrCode(path.join(archived.worktreePath, '.env'))).toBe('APP_ENV=current\n');
  expect(await readOrCode(path.join(archived.worktreePath, 'local.json'))).toBe('worktree\n');
});

it('rejects include rules that point outside the project while restoring valid files', async () => {
  const archived = await archiveWorktree('outside-rule', '../secret\n/../secret\nnested/../../secret\n.env\n');
  await fs.writeFile(path.join(archived.baseRepo, '..', 'secret'), 'outside\n');

  await expectRestored(archived);

  expect(await readOrCode(path.join(archived.worktreePath, '.env'))).toBe(FAKE_ENV);
  expect(await readOrCode(path.join(archived.worktreePath, 'secret'))).toBe('ENOENT');
  expect(await readOrCode(path.join(archived.worktreePath, '..', 'secret'))).toBe('ENOENT');
});

it('does not carry a linked directory into the restored worktree', async () => {
  const archived = await archiveWorktree('linked-directory', 'linked\nlinked/**\n.env\n');
  const outside = path.join(archived.baseRepo, '..', 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret'), 'outside\n');
  await fs.symlink(outside, path.join(archived.baseRepo, 'linked'), 'junction');

  await expectRestored(archived);

  expect(await readOrCode(path.join(archived.worktreePath, '.env'))).toBe(FAKE_ENV);
  await expect(fs.lstat(path.join(archived.worktreePath, 'linked'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('logs a file that cannot be copied and still completes the restore', async () => {
  const archived = await archiveWorktree('copy-failure', 'config/**\n.env\n', async ({ worktreePath }) => {
    await fs.writeFile(path.join(worktreePath, 'config'), 'worktree file\n');
  });
  await fs.mkdir(path.join(archived.baseRepo, 'config'));
  await fs.writeFile(path.join(archived.baseRepo, 'config', 'local.json'), '{}\n');

  await expectRestored(archived);

  expect(await readOrCode(path.join(archived.worktreePath, '.env'))).toBe(FAKE_ENV);
  expect(await readOrCode(path.join(archived.worktreePath, 'config'))).toBe('worktree file\n');
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('1 include files failed to copy'),
    [expect.stringMatching(/^config\/local\.json: E[A-Z]+$/)],
  );
});
