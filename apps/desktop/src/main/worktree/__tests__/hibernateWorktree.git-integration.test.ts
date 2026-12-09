import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const liveRefsMock = vi.hoisted(() => ({
  paths: new Set<string>() as ReadonlySet<string> | null,
}));

vi.mock('../liveSessionRefs', async () => {
  const actual = await vi.importActual<typeof import('../liveSessionRefs')>('../liveSessionRefs');
  return {
    ...actual,
    loadLiveSessionPathKeys: vi.fn(async () => liveRefsMock.paths),
  };
});

import { commitVolatileAppSession } from '../../appSessionState';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { checkoutMissingSnapshotFiles, listSnapshotRefs } from '../contentSnapshot';
import {
  findAlreadyHibernatedWorktree,
  hibernateManagedWorktreeWith,
  materializeVerifiedLfsFiles,
  preflightHibernateManagedWorktree,
} from '../hibernateWorktreeCore';
import { readRecycleRecord, writeRecycleRecord } from '../recycleJournal';
import { formatDirectoryIdentity } from '../resourceSafety';
import { restoreRecordedWorktreeWith } from '../restoreRecoveryCore';
import type { WorktreeMeta } from '../types';
import * as store from '../worktreeStore';

const OWNER_ID = 'hibernate-git-owner';
let root = '';
let userDataDir = '';
let appDataDir = '';
let sequence = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).trim();
}

async function createWorktreeFixture(namePrefix = 'wt'): Promise<{
  sessionId: string;
  repoDir: string;
  worktreePath: string;
  branch: string;
  meta: WorktreeMeta;
}> {
  const suffix = `${namePrefix}-${++sequence}`;
  const repoDir = path.join(root, `repo-${suffix}`);
  await fs.mkdir(repoDir, { recursive: true });
  git(repoDir, 'init', '-b', 'main');
  await fs.writeFile(path.join(repoDir, 'README.md'), 'base\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'init');

  const worktreeName = `task-${suffix}`;
  const branch = `cindy/${worktreeName}`;
  const worktreePath = path.join(repoDir, '.cindy-worktrees', worktreeName);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  git(repoDir, 'worktree', 'add', '-b', branch, worktreePath, 'main');

  const sessionId = `session-${suffix}`;
  const meta: WorktreeMeta = {
    sessionId,
    name: worktreeName,
    path: worktreePath,
    baseRepo: repoDir,
    branch,
    sourceBranch: 'main',
    createdAt: new Date().toISOString(),
    generation: randomUUID(),
    ownerStamp: { dataOwnerId: OWNER_ID },
  };
  await store.set(sessionId, meta, undefined, { syncDb: false });
  return { sessionId, repoDir, worktreePath, branch, meta };
}

async function runHibernate(meta: WorktreeMeta, options?: { requireClean?: boolean }) {
  return hibernateManagedWorktreeWith(
    meta,
    {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
    },
    options,
  );
}

async function runRestore(sessionId: string, worktreePath: string) {
  return restoreRecordedWorktreeWith(sessionId, worktreePath, {
    extractRecoveryArchive: async () => {
      throw new Error('unexpected archive extract');
    },
    inventoryWorktree: async () => ({}),
    verifyRecoveryArchive: async () => {},
    withRuntimeGuard: (task) => task(() => true),
  });
}

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hibernate-git-')));
  userDataDir = path.join(root, 'user-data');
  appDataDir = path.join(root, 'app-data');
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  configureUserDataDir(userDataDir);
  configureAppDataDir(appDataDir);
  commitVolatileAppSession('cloud', OWNER_ID);
});

beforeEach(() => {
  liveRefsMock.paths = new Set();
});

afterAll(async () => {
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('hibernateWorktreeCore real-Git integration', () => {
  it('hibernates a clean managed worktree preserving local branch, reports idempotency, and supports repeat restore cycles', async () => {
    const f = await createWorktreeFixture('clean');
    const head = git(f.worktreePath, 'rev-parse', 'HEAD');

    const res1 = await runHibernate(f.meta);
    expect(res1).toMatchObject({
      ok: true,
      worktreePath: f.worktreePath,
      baseRepo: f.repoDir,
      branch: f.branch,
      snapshotHead: head,
      dirtyArchived: false,
      alreadyHibernated: false,
      restorable: true,
    });

    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(f.repoDir, 'rev-parse', '--verify', `refs/heads/${f.branch}`)).toBe(head);
    expect(store.get(f.sessionId)).toBeNull();

    const record = await readRecycleRecord(f.worktreePath, f.sessionId);
    expect(record?.phase).toBe('removed');
    expect(record?.losslessVerify).toEqual({ preserveBranch: true });

    const already = await findAlreadyHibernatedWorktree(f.sessionId, f.worktreePath, OWNER_ID, fs);
    expect(already).toMatchObject({ ok: true, alreadyHibernated: true, restorable: true, branch: f.branch });

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(git(f.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(f.branch);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');

    await fs.writeFile(path.join(f.worktreePath, 'commit2.txt'), 'round-2\n');
    git(f.worktreePath, 'add', 'commit2.txt');
    git(f.worktreePath, 'commit', '-m', 'second commit');
    const head2 = git(f.worktreePath, 'rev-parse', 'HEAD');

    const restoredMeta = store.get(f.sessionId)!;
    expect(restoredMeta).not.toBeNull();
    const res2 = await runHibernate(restoredMeta);
    expect(res2).toMatchObject({ ok: true, snapshotHead: head2, dirtyArchived: false });
    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(f.repoDir, 'rev-parse', '--verify', `refs/heads/${f.branch}`)).toBe(head2);

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(head2);
    expect(await fs.readFile(path.join(f.worktreePath, 'commit2.txt'), 'utf8')).toBe('round-2\n');
  }, 20_000);

  it('archives and losslessly restores dirty tracked, staged, untracked, symlink, and executable files, while requireClean refuses cleanly', async () => {
    const f = await createWorktreeFixture('dirty');
    await fs.writeFile(path.join(f.worktreePath, 'README.md'), 'modified tracked\n');
    await fs.writeFile(path.join(f.worktreePath, 'staged.txt'), 'staged content\n');
    git(f.worktreePath, 'add', 'staged.txt');
    await fs.writeFile(path.join(f.worktreePath, 'untracked.txt'), 'untracked content\n');
    const scriptPath = path.join(f.worktreePath, 'run.sh');
    await fs.writeFile(scriptPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    await fs.chmod(scriptPath, 0o755);
    await fs.symlink('README.md', path.join(f.worktreePath, 'link-to-readme'));

    const refused = await runHibernate(f.meta, { requireClean: true });
    expect(refused).toMatchObject({ ok: false, code: 'WORKTREE_DIRTY', reason: 'dirty-worktree' });
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);

    const archived = await runHibernate(f.meta, { requireClean: false });
    expect(archived).toMatchObject({ ok: true, dirtyArchived: true, restorable: true });
    await expect(fs.lstat(f.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('modified tracked\n');
    expect(await fs.readFile(path.join(f.worktreePath, 'staged.txt'), 'utf8')).toBe('staged content\n');
    expect(await fs.readFile(path.join(f.worktreePath, 'untracked.txt'), 'utf8')).toBe('untracked content\n');
    expect(await fs.readlink(path.join(f.worktreePath, 'link-to-readme'))).toBe('README.md');
    if (process.platform !== 'win32') {
      const mode = (await fs.lstat(path.join(f.worktreePath, 'run.sh'))).mode;
      expect((mode & 0o111) !== 0).toBe(true);
    }
    expect(git(f.worktreePath, 'diff', '--cached', '--name-only')).toBe('staged.txt');
  });

  it('rejects POSIX executable-bit mismatch even when core.filemode is false', async () => {
    if (process.platform === 'win32') return;
    const f = await createWorktreeFixture('filemode');
    git(f.repoDir, 'config', 'core.filemode', 'false');
    await fs.chmod(path.join(f.worktreePath, 'README.md'), 0o755);

    const res = await runHibernate(f.meta);
    expect(res).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'executable-mode-mismatch',
    });
    expect((await listSnapshotRefs(f.repoDir)).size).toBe(0);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
  });

  it('deterministically materializes cached LFS files offline under skip-smudge and fails closed if LFS cache is corrupted', async () => {
    const f = await createWorktreeFixture('lfs');
    const binaryPayload = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, ...Buffer.from('cindy-lfs-payload-v1')]);
    const sha256 = createHash('sha256').update(binaryPayload).digest('hex');
    const pointerText = `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256}\nsize ${binaryPayload.length}\n`;

    const gitCommonDir = git(f.repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const lfsObjPath = path.join(gitCommonDir, 'lfs', 'objects', sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    await fs.mkdir(path.dirname(lfsObjPath), { recursive: true });
    await fs.writeFile(lfsObjPath, binaryPayload);

    const cleanScript = path.join(root, 'fake-lfs-clean.mjs');
    await fs.writeFile(
      cleanScript,
      [
        "import { createHash } from 'node:crypto';",
        "import fs from 'node:fs';",
        'const chunks = [];',
        'for await (const c of process.stdin) chunks.push(c);',
        'const buf = Buffer.concat(chunks);',
        "const text = buf.toString('utf8');",
        "if (text.startsWith('version https://git-lfs.github.com/spec/v1\\n')) { process.stdout.write(buf); } else {",
        "  const h = createHash('sha256').update(buf).digest('hex');",
        '  process.stdout.write(`version https://git-lfs.github.com/spec/v1\\noid sha256:${h}\\nsize ${buf.length}\\n`);',
        '}',
      ].join('\n'),
    );

    git(f.repoDir, 'config', 'filter.lfs.clean', `${process.execPath} ${cleanScript}`);
    git(f.repoDir, 'config', 'filter.lfs.smudge', 'cat');

    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(path.join(f.worktreePath, 'model.bin'), binaryPayload);
    git(f.worktreePath, 'add', '.gitattributes', 'model.bin');
    git(f.worktreePath, 'commit', '-m', 'add lfs asset');

    expect(git(f.worktreePath, 'show', 'HEAD:model.bin')).toBe(pointerText.trim());
    expect(Buffer.compare(await fs.readFile(path.join(f.worktreePath, 'model.bin')), binaryPayload)).toBe(0);

    const res = await runHibernate(f.meta);
    expect(res).toMatchObject({ ok: true, dirtyArchived: false, restorable: true });
    const record = await readRecycleRecord(f.worktreePath, f.sessionId);
    expect(record?.losslessVerify?.lfsMaterialized).toEqual(['model.bin']);

    vi.stubEnv('GIT_LFS_SKIP_SMUDGE', '1');
    try {
      expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
      const restoredBytes = await fs.readFile(path.join(f.worktreePath, 'model.bin'));
      expect(Buffer.compare(restoredBytes, binaryPayload)).toBe(0);
    } finally {
      vi.stubEnv('GIT_LFS_SKIP_SMUDGE', '');
    }

    const restoredMeta = store.get(f.sessionId)!;
    const res2 = await runHibernate(restoredMeta);
    expect(res2.ok).toBe(true);
    const refsBeforeFailedRestore = await listSnapshotRefs(f.repoDir);
    expect(refsBeforeFailedRestore.size).toBeGreaterThan(0);

    await fs.writeFile(lfsObjPath, Buffer.from('corrupted-cache'));
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(false);
    const failedRecord = await readRecycleRecord(f.worktreePath, f.sessionId);
    expect(failedRecord?.phase).not.toBe('restored');
    expect([...(await listSnapshotRefs(f.repoDir)).entries()]).toEqual([...refsBeforeFailedRestore.entries()]);
  }, 20_000);

  it('fails closed on empty dirs, ignored files, nested git repos, unmerged index, and active git operations', async () => {
    const fEmpty = await createWorktreeFixture('empty');
    await fs.mkdir(path.join(fEmpty.worktreePath, 'empty-dir'));
    expect(await runHibernate(fEmpty.meta)).toMatchObject({ ok: false, reason: 'empty-directory' });

    const fIgnored = await createWorktreeFixture('ignored');
    await fs.writeFile(path.join(fIgnored.worktreePath, '.gitignore'), 'local.log\n');
    git(fIgnored.worktreePath, 'add', '.gitignore');
    git(fIgnored.worktreePath, 'commit', '-m', 'ignore');
    await fs.writeFile(path.join(fIgnored.worktreePath, 'local.log'), 'secret build output\n');
    expect(await runHibernate(fIgnored.meta)).toMatchObject({ ok: false, reason: 'ignored-files' });

    const fNested = await createWorktreeFixture('nested');
    const nestedRepo = path.join(fNested.worktreePath, 'subrepo');
    await fs.mkdir(nestedRepo);
    git(nestedRepo, 'init', '-b', 'main');
    expect(await runHibernate(fNested.meta)).toMatchObject({ ok: false, reason: 'nested-repository' });

    const fConflict = await createWorktreeFixture('conflict');
    git(fConflict.repoDir, 'checkout', '-b', 'side');
    await fs.writeFile(path.join(fConflict.repoDir, 'README.md'), 'side change\n');
    git(fConflict.repoDir, 'commit', '-am', 'side');
    await fs.writeFile(path.join(fConflict.worktreePath, 'README.md'), 'worktree change\n');
    git(fConflict.worktreePath, 'commit', '-am', 'wt');
    expect(() => git(fConflict.worktreePath, 'merge', 'side')).toThrow();
    expect(await runHibernate(fConflict.meta)).toMatchObject({ ok: false, reason: 'active-git-operation' });
    const wtGitDir = git(fConflict.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    await fs.rm(path.join(wtGitDir, 'MERGE_HEAD'), { force: true });
    await fs.rm(path.join(wtGitDir, 'MERGE_MSG'), { force: true });
    await fs.rm(path.join(wtGitDir, 'MERGE_MODE'), { force: true });
    expect(await runHibernate(fConflict.meta)).toMatchObject({ ok: false, reason: 'unmerged-index' });
  }, 20_000);

  it('fails closed on keep sentinel, custom filters, EOL conversion, submodules, live refs, and unmanaged paths', async () => {
    const fKeep = await createWorktreeFixture('keep');
    await fs.writeFile(path.join(fKeep.worktreePath, '.worktree-keep'), '');
    expect(await runHibernate(fKeep.meta)).toMatchObject({ ok: false, code: 'WORKTREE_KEPT', reason: 'keep-sentinel' });

    const fFilter = await createWorktreeFixture('filter');
    await fs.writeFile(path.join(fFilter.worktreePath, '.gitattributes'), '*.txt filter=custom\n');
    await fs.writeFile(path.join(fFilter.worktreePath, 'a.txt'), 'hello\n');
    git(fFilter.worktreePath, 'add', '.gitattributes', 'a.txt');
    git(fFilter.worktreePath, 'commit', '-m', 'custom filter');
    expect(await runHibernate(fFilter.meta)).toMatchObject({ ok: false, reason: 'unsupported-transform' });

    const fEol = await createWorktreeFixture('eol');
    git(fEol.repoDir, 'config', 'core.autocrlf', 'true');
    expect(await runHibernate(fEol.meta)).toMatchObject({ ok: false, reason: 'unsupported-eol-transform' });

    const fSub = await createWorktreeFixture('sub');
    const subSource = path.join(root, 'sub-source');
    await fs.mkdir(subSource, { recursive: true });
    git(subSource, 'init', '-b', 'main');
    await fs.writeFile(path.join(subSource, 's.txt'), 'sub\n');
    git(subSource, 'add', '.');
    git(subSource, 'commit', '-m', 'sub init');
    git(fSub.worktreePath, '-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'vendor');
    git(fSub.worktreePath, 'commit', '-m', 'add submodule');
    expect(await runHibernate(fSub.meta)).toMatchObject({ ok: false, reason: 'submodule-unsupported' });

    const fRef = await createWorktreeFixture('ref');
    liveRefsMock.paths = new Set([fRef.worktreePath]);
    expect(await runHibernate(fRef.meta)).toMatchObject({ ok: false, code: 'WORKTREE_REFERENCED' });

    const fUnmanaged = await createWorktreeFixture('unmanaged');
    const fakeMeta: WorktreeMeta = { ...fUnmanaged.meta, path: fUnmanaged.repoDir };
    expect(await preflightHibernateManagedWorktree(fakeMeta, OWNER_ID, fs)).toMatchObject({
      ok: false,
      code: 'WORKTREE_NOT_MANAGED',
    });
  }, 20_000);

  it('aborts before destructive git removal when admission is revoked right before deletion', async () => {
    const f = await createWorktreeFixture('revoke');
    let revoked = false;
    let canHibernateCalls = 0;
    const res = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {
        if (revoked) throw new Error('admission revoked before remove');
      },
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => {
        canHibernateCalls += 1;
        if (canHibernateCalls >= 2) {
          setTimeout(() => {
            revoked = true;
          }, 0);
          revoked = true;
        }
        return { ok: true };
      },
    });
    expect(res).toMatchObject({ ok: false, code: 'OWNER_CHANGED', reason: 'admission-revoked' });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'README.md'), 'utf8')).toBe('base\n');
  }, 20_000);

  it('rejects POSIX LFS filenames containing literal backslash before deletion so journal stays readable', async () => {
    if (process.platform === 'win32') return;
    const f = await createWorktreeFixture('lfs-backslash');
    const payload = Buffer.from('lfs-backslash-payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const gitCommonDir = git(f.repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const lfsObjPath = path.join(gitCommonDir, 'lfs', 'objects', sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    await fs.mkdir(path.dirname(lfsObjPath), { recursive: true });
    await fs.writeFile(lfsObjPath, payload);

    const cleanScript = path.join(root, 'fake-lfs-clean-bs.mjs');
    await fs.writeFile(
      cleanScript,
      [
        "import { createHash } from 'node:crypto';",
        'const chunks = [];',
        'for await (const c of process.stdin) chunks.push(c);',
        'const buf = Buffer.concat(chunks);',
        "const text = buf.toString('utf8');",
        "if (text.startsWith('version https://git-lfs.github.com/spec/v1\\n')) { process.stdout.write(buf); } else {",
        "  const h = createHash('sha256').update(buf).digest('hex');",
        '  process.stdout.write(`version https://git-lfs.github.com/spec/v1\\noid sha256:${h}\\nsize ${buf.length}\\n`);',
        '}',
      ].join('\n'),
    );
    git(f.repoDir, 'config', 'filter.lfs.clean', `${process.execPath} ${cleanScript}`);
    git(f.repoDir, 'config', 'filter.lfs.smudge', 'cat');

    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(path.join(f.worktreePath, 'bad\\name.bin'), payload);
    git(f.worktreePath, 'add', '.gitattributes', 'bad\\name.bin');
    git(f.worktreePath, 'commit', '-m', 'add backslash lfs');

    const res = await runHibernate(f.meta);
    expect(res).toMatchObject({ ok: false, code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'unsupported-lfs-path' });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();
  }, 20_000);

  it('rejects Windows native EOL conversion for LF files with text=auto before deletion, while allowing explicit core.eol=lf', async () => {
    const f = await createWorktreeFixture('win-native-eol');
    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '* text=auto\n');
    await fs.writeFile(path.join(f.worktreePath, 'lf.txt'), 'line1\nline2\n');
    git(f.worktreePath, 'add', '.gitattributes', 'lf.txt');
    git(f.worktreePath, 'commit', '-m', 'text auto lf');

    const winBlocked = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
      platform: 'win32',
    });
    expect(winBlocked).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'unsupported-eol-transform',
    });
    expect((await fs.lstat(f.worktreePath)).isDirectory()).toBe(true);
    expect(await readRecycleRecord(f.worktreePath, f.sessionId)).toBeNull();

    git(f.repoDir, 'config', 'core.eol', 'lf');
    const winExplicitLf = await hibernateManagedWorktreeWith(f.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
      platform: 'win32',
    });
    expect(winExplicitLf).toMatchObject({ ok: true, restorable: true });
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    expect(await fs.readFile(path.join(f.worktreePath, 'lf.txt'), 'utf8')).toBe('line1\nline2\n');

    const fLegacy = await createWorktreeFixture('win-legacy-crlf');
    await fs.writeFile(path.join(fLegacy.worktreePath, '.gitattributes'), '*.txt crlf\n');
    await fs.writeFile(path.join(fLegacy.worktreePath, 'legacy.txt'), 'a\nb\n');
    git(fLegacy.worktreePath, 'add', '.gitattributes', 'legacy.txt');
    git(fLegacy.worktreePath, 'commit', '-m', 'legacy crlf attr');
    const legacyWinBlocked = await hibernateManagedWorktreeWith(fLegacy.meta, {
      fsOps: fs,
      ownerId: OWNER_ID,
      assertAdmission: () => {},
      withRuntimeGuard: (task) => task(() => true),
      withScheduleFence: (task) => task(),
      canHibernate: async () => ({ ok: true }),
      platform: 'win32',
    });
    expect(legacyWinBlocked).toMatchObject({
      ok: false,
      code: 'WORKTREE_UNSUPPORTED_STATE',
      reason: 'unsupported-eol-transform',
    });
    expect((await fs.lstat(fLegacy.worktreePath)).isDirectory()).toBe(true);
  }, 20_000);

  it('recovers from interrupted LFS materialization leaving a journal-owned staging file and already-materialized sibling, while failing closed on foreign files', async () => {
    const f = await createWorktreeFixture('lfs-crash-resume');
    const payloadA = Buffer.from('lfs-alpha-payload-1234567890');
    const payloadB = Buffer.from('lfs-beta-payload-abcdefghij');
    const shaA = createHash('sha256').update(payloadA).digest('hex');
    const shaB = createHash('sha256').update(payloadB).digest('hex');
    const gitCommonDir = git(f.repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    for (const [sha, payload] of [[shaA, payloadA], [shaB, payloadB]] as const) {
      const objPath = path.join(gitCommonDir, 'lfs', 'objects', sha.slice(0, 2), sha.slice(2, 4), sha);
      await fs.mkdir(path.dirname(objPath), { recursive: true });
      await fs.writeFile(objPath, payload);
    }

    const cleanScript = path.join(root, 'fake-lfs-clean-resume.mjs');
    await fs.writeFile(
      cleanScript,
      [
        "import { createHash } from 'node:crypto';",
        'const chunks = [];',
        'for await (const c of process.stdin) chunks.push(c);',
        'const buf = Buffer.concat(chunks);',
        "const text = buf.toString('utf8');",
        "if (text.startsWith('version https://git-lfs.github.com/spec/v1\\n')) { process.stdout.write(buf); } else {",
        "  const h = createHash('sha256').update(buf).digest('hex');",
        '  process.stdout.write(`version https://git-lfs.github.com/spec/v1\\noid sha256:${h}\\nsize ${buf.length}\\n`);',
        '}',
      ].join('\n'),
    );
    git(f.repoDir, 'config', 'filter.lfs.clean', `${process.execPath} ${cleanScript}`);
    git(f.repoDir, 'config', 'filter.lfs.smudge', 'cat');

    await fs.mkdir(path.join(f.worktreePath, 'assets'), { recursive: true });
    await fs.writeFile(path.join(f.worktreePath, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(path.join(f.worktreePath, '.gitignore'), '.cindy-lfs-restore-*\n');
    await fs.writeFile(path.join(f.worktreePath, 'assets', 'a.bin'), payloadA);
    await fs.writeFile(path.join(f.worktreePath, 'assets', 'b.bin'), payloadB);
    git(f.worktreePath, 'add', '.gitattributes', '.gitignore', 'assets/a.bin', 'assets/b.bin');
    git(f.worktreePath, 'commit', '-m', 'add two lfs assets');

    const hibernated = await runHibernate(f.meta);
    expect(hibernated).toMatchObject({ ok: true, restorable: true });

    const record = await readRecycleRecord(f.worktreePath, f.sessionId);
    expect(record?.losslessVerify?.lfsMaterialized).toEqual(['assets/a.bin', 'assets/b.bin']);

    git(f.repoDir, 'config', '--unset', 'filter.lfs.clean');
    git(f.repoDir, 'config', '--unset', 'filter.lfs.smudge');

    const restoredGeneration = randomUUID();
    git(f.repoDir, 'worktree', 'add', '--no-checkout', f.worktreePath, f.branch);
    await checkoutMissingSnapshotFiles(f.worktreePath, record!.snapshot!.tree, { skipLfsSmudge: true });
    const partialMaterialized = await materializeVerifiedLfsFiles(
      f.worktreePath,
      f.repoDir,
      record!.snapshot!.tree,
      ['assets/a.bin'],
      fs,
      { restoredGeneration, guardHeld: () => true },
    );
    expect(partialMaterialized).toBe(true);

    const dirStat = await fs.lstat(f.worktreePath, { bigint: true });
    await writeRecycleRecord({
      ...record!,
      phase: 'restoring',
      restoredGeneration,
      directoryIdentity: formatDirectoryIdentity(dirStat),
    });

    const ownedStagingPath = path.join(f.worktreePath, 'assets', `.cindy-lfs-restore-${restoredGeneration}`);
    const foreignStagingPath = path.join(f.worktreePath, 'assets', `.cindy-lfs-restore-${randomUUID()}`);
    await fs.writeFile(ownedStagingPath, 'partial-bytes');
    await fs.writeFile(foreignStagingPath, 'foreign-bytes');

    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(false);
    expect(await fs.readFile(foreignStagingPath, 'utf8')).toBe('foreign-bytes');
    await fs.unlink(foreignStagingPath);

    await fs.writeFile(ownedStagingPath, 'partial-bytes-again');
    expect(await runRestore(f.sessionId, f.worktreePath)).toBe(true);
    await expect(fs.lstat(ownedStagingPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(f.worktreePath, 'assets', 'a.bin'))).toEqual(payloadA);
    expect(await fs.readFile(path.join(f.worktreePath, 'assets', 'b.bin'))).toEqual(payloadB);
    expect((await readRecycleRecord(f.worktreePath, f.sessionId))?.phase).toBe('restored');
  }, 20_000);
});
