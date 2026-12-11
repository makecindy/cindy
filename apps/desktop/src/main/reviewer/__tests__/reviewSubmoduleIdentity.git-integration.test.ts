import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 120_000 : 60_000 });

import { runGit } from '../../git-review/gitRunner';
import { readStatus } from '../../git-review/statusReader';
import type { ReviewScope } from '../../git-review/types';
import {
  readReviewSubmoduleIdentity,
  ReviewSubmoduleIdentityError,
} from '../reviewSubmoduleIdentity';

let workRoot: string;
let parentPath: string;

const canLinkFile = (() => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'review-submodule-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    fsSync.writeFileSync(target, 'probe');
    fsSync.symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
})();

async function configureRepo(dir: string): Promise<void> {
  await runGit(['config', 'user.email', 'test@xdt.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'XDT Test'], { cwd: dir });
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
}

async function initRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await runGit(['init'], { cwd: dir });
  await configureRepo(dir);
}

async function setupParentWithSubmodule(): Promise<{ parent: string; sub: string }> {
  const upstream = path.join(workRoot, 'lib-upstream');
  await initRepo(upstream);
  await fs.writeFile(path.join(upstream, 'inner.txt'), 'inner-v1\n');
  await runGit(['add', 'inner.txt'], { cwd: upstream });
  await runGit(['commit', '--no-gpg-sign', '-m', 'inner seed'], { cwd: upstream });

  const parent = path.join(workRoot, 'parent');
  await initRepo(parent);
  await fs.writeFile(path.join(parent, 'root.txt'), 'root\n');
  await runGit(['add', 'root.txt'], { cwd: parent });
  await runGit(['commit', '--no-gpg-sign', '-m', 'parent seed'], { cwd: parent });
  await runGit(
    ['-c', 'protocol.file.allow=always', 'submodule', 'add', upstream, 'vendor/lib'],
    { cwd: parent },
  );
  await runGit(['commit', '--no-gpg-sign', '-m', 'add submodule'], { cwd: parent });
  const sub = path.join(parent, 'vendor', 'lib');
  await configureRepo(sub);
  return { parent, sub };
}

beforeEach(async () => {
  workRoot = await fs.mkdtemp(path.join((await import('node:os')).tmpdir(), 'xdt-review-submodule-'));
  parentPath = '';
});

afterEach(async () => {
  await fs.rm(workRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe('readReviewSubmoduleIdentity (#2463)', () => {
  it('binds inner dirty content: swapping one internal edit for another changes the manifest', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    const inner = path.join(sub, 'inner.txt');

    await fs.writeFile(inner, 'inner-vA\n');
    const withEditA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    await fs.writeFile(inner, 'inner-vB\n');
    const withEditB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(withEditA.identities).toHaveLength(1);
    expect(withEditA.hashedContent).toBe(true);
    expect(withEditB.identities).not.toEqual(withEditA.identities);
  });

  it('binds the inner staged identity: index blob swap with restored worktree changes the manifest', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    const inner = path.join(sub, 'inner.txt');

    await fs.writeFile(inner, 'inner-vA\n');
    await runGit(['add', 'inner.txt'], { cwd: sub });
    const stagedA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    await fs.writeFile(inner, 'inner-vB\n');
    await runGit(['add', 'inner.txt'], { cwd: sub });
    await fs.writeFile(inner, 'inner-vA\n');
    const stagedB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(stagedB.identities).not.toEqual(stagedA.identities);
  });

  it('keeps a clean submodule manifest stable and records gitlink + inner HEAD', async () => {
    const { parent } = await setupParentWithSubmodule();
    parentPath = parent;

    const first = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    const second = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(second).toEqual(first);
    const identity = first.identities[0];
    expect(identity.path).toBe('vendor/lib');
    expect(identity.indexRecord).toMatch(/^160000 0 [0-9a-f]{40,64}$/);
    expect(identity.headRecord).toMatch(/^160000 commit [0-9a-f]{40,64}$/);
    expect(identity.subHead).toMatch(/^[0-9a-f]{40,64}$/);
    expect(identity.stagedIdentity).toEqual([]);
    expect(identity.dirtyContentFingerprint).toBeNull();
    expect(first.hashedContent).toBe(false);
  });

  it('changes the manifest when the inner checkout moves to another commit', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    const before = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    await fs.writeFile(path.join(sub, 'inner.txt'), 'inner-v2\n');
    await runGit(['commit', '--no-gpg-sign', '-am', 'inner v2'], { cwd: sub });
    const after = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(after.identities[0].subHead).not.toBe(before.identities[0].subHead);
    expect(after.identities[0].indexRecord).toBe(before.identities[0].indexRecord);
  });

  it('records an uninitialized submodule without touching inner state', async () => {
    const { parent } = await setupParentWithSubmodule();
    parentPath = parent;
    await runGit(['submodule', 'deinit', '-f', 'vendor/lib'], { cwd: parent });

    const result = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(result.identities[0].subHead).toBe('uninitialized');
    expect(result.identities[0].indexRecord).toMatch(/^160000 0 [0-9a-f]{40,64}$/);
    expect(result.hashedContent).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'fails closed (not uninitialized) when the submodule worktree is unreadable',
    async () => {
      const { parent, sub } = await setupParentWithSubmodule();
      parentPath = parent;
      try {
        await fs.chmod(sub, 0o000);
        await expect(
          readReviewSubmoduleIdentity(parentPath, ['vendor/lib']),
        ).rejects.toThrow();
      } finally {
        await fs.chmod(sub, 0o755);
      }
    },
  );

  it('treats a fully removed submodule worktree as uninitialized', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    await runGit(['submodule', 'deinit', '-f', 'vendor/lib'], { cwd: parent });
    await fs.rm(sub, { recursive: true, force: true });

    const result = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(result.identities[0].subHead).toBe('uninitialized');
  });

  it('shares one content-hash budget across submodules instead of resetting per repo', async () => {
    const upstream = path.join(workRoot, 'lib-upstream');
    await initRepo(upstream);
    await fs.writeFile(path.join(upstream, 'inner.txt'), 'seed\n');
    await runGit(['add', 'inner.txt'], { cwd: upstream });
    await runGit(['commit', '--no-gpg-sign', '-m', 'inner seed'], { cwd: upstream });

    const parent = path.join(workRoot, 'parent');
    await initRepo(parent);
    await fs.writeFile(path.join(parent, 'root.txt'), 'root\n');
    await runGit(['add', 'root.txt'], { cwd: parent });
    await runGit(['commit', '--no-gpg-sign', '-m', 'parent seed'], { cwd: parent });
    for (const name of ['vendor/a', 'vendor/b']) {
      await runGit(
        ['-c', 'protocol.file.allow=always', 'submodule', 'add', upstream, name],
        { cwd: parent },
      );
      await configureRepo(path.join(parent, ...name.split('/')));
    }
    await runGit(['commit', '--no-gpg-sign', '-m', 'add submodules'], { cwd: parent });
    parentPath = parent;
    await fs.writeFile(path.join(parent, 'vendor', 'a', 'inner.txt'), 'dirtyA\n');
    await fs.writeFile(path.join(parent, 'vendor', 'b', 'inner.txt'), 'dirtyB\n');

    await expect(
      readReviewSubmoduleIdentity(parentPath, ['vendor/a'], { maxContentBytes: 8 }),
    ).resolves.toBeTruthy();
    await expect(
      readReviewSubmoduleIdentity(parentPath, ['vendor/b'], { maxContentBytes: 8 }),
    ).resolves.toBeTruthy();
    await expect(
      readReviewSubmoduleIdentity(parentPath, ['vendor/a', 'vendor/b'], { maxContentBytes: 8 }),
    ).rejects.toThrow();
  });

  it('binds a gitlink-to-regular-file typechange to the file bytes instead of erroring', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    await fs.rm(sub, { recursive: true, force: true });
    await fs.writeFile(sub, 'file-vA\n');

    const withA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(withA.identities[0].subHead).toBe('typechange');
    expect(withA.identities[0].dirtyContentFingerprint).not.toBeNull();
    expect(withA.hashedContent).toBe(true);

    await fs.writeFile(sub, 'file-vB\n');
    const withB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(withB.identities).not.toEqual(withA.identities);
  });

  it('queries inner paths in pathspec batches identically to a single call', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    for (const name of ['d1.txt', 'd2.txt', 'd3.txt']) {
      await fs.writeFile(path.join(sub, name), `${name}\n`);
    }
    await runGit(['add', '--', 'd1.txt', 'd2.txt'], { cwd: sub });

    const single = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    const batched = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib'], {
      batch: { maxBatchPaths: 1, maxBatchPathspecBytes: 8 },
    });
    expect(batched).toEqual(single);
  });

  it('counts staged identity records against the shared path budget', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    await fs.writeFile(path.join(sub, 's1.txt'), 'one\n');
    await fs.writeFile(path.join(sub, 's2.txt'), 'two\n');
    await runGit(['add', '--', 's1.txt', 's2.txt'], { cwd: sub });

    await expect(
      readReviewSubmoduleIdentity(parentPath, ['vendor/lib'], { maxContentPaths: 2 }),
    ).rejects.toThrow(/content-path budget/);
    await expect(
      readReviewSubmoduleIdentity(parentPath, ['vendor/lib'], { maxContentPaths: 3 }),
    ).resolves.toBeTruthy();
  });

  it('allows the shared byte budget to be exactly exhausted by earlier submodules', async () => {
    const upstream = path.join(workRoot, 'lib-upstream');
    await initRepo(upstream);
    await fs.writeFile(path.join(upstream, 'inner.txt'), 'seed\n');
    await runGit(['add', 'inner.txt'], { cwd: upstream });
    await runGit(['commit', '--no-gpg-sign', '-m', 'inner seed'], { cwd: upstream });

    const parent = path.join(workRoot, 'parent');
    await initRepo(parent);
    await fs.writeFile(path.join(parent, 'root.txt'), 'root\n');
    await runGit(['add', 'root.txt'], { cwd: parent });
    await runGit(['commit', '--no-gpg-sign', '-m', 'parent seed'], { cwd: parent });
    for (const name of ['vendor/a', 'vendor/b']) {
      await runGit(
        ['-c', 'protocol.file.allow=always', 'submodule', 'add', upstream, name],
        { cwd: parent },
      );
      await configureRepo(path.join(parent, ...name.split('/')));
    }
    await runGit(['commit', '--no-gpg-sign', '-m', 'add submodules'], { cwd: parent });
    parentPath = parent;
    await fs.writeFile(path.join(parent, 'vendor', 'a', 'inner.txt'), 'dirtyA\n');
    await fs.writeFile(path.join(parent, 'vendor', 'b', 'zero.txt'), '');

    await expect(
      readReviewSubmoduleIdentity(parentPath, ['vendor/a', 'vendor/b'], { maxContentBytes: 7 }),
    ).resolves.toBeTruthy();
  });

  it('records every index stage for an unmerged gitlink instead of keeping only the last', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    const { stdout: baseOut } = await runGit(['rev-parse', 'HEAD'], { cwd: sub });
    const base = baseOut.trim();

    await runGit(['checkout', '-b', 'left'], { cwd: parent });
    await fs.writeFile(path.join(sub, 'inner.txt'), 'sub-left\n');
    await runGit(['commit', '--no-gpg-sign', '-am', 'sub left'], { cwd: sub });
    await runGit(['add', 'vendor/lib'], { cwd: parent });
    await runGit(['commit', '--no-gpg-sign', '-m', 'parent left'], { cwd: parent });

    await runGit(['checkout', '-b', 'right', 'HEAD~1'], { cwd: parent });
    await runGit(['checkout', base], { cwd: sub });
    await fs.writeFile(path.join(sub, 'inner.txt'), 'sub-right\n');
    await runGit(['commit', '--no-gpg-sign', '-am', 'sub right'], { cwd: sub });
    await runGit(['add', 'vendor/lib'], { cwd: parent });
    await runGit(['commit', '--no-gpg-sign', '-m', 'parent right'], { cwd: parent });

    await runGit(['merge', 'left'], { cwd: parent, allowedExitCodes: [0, 1] });

    const result = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    const rows = result.identities[0].indexRecord.split(',');
    expect(rows).toHaveLength(3);
    expect([...rows].sort()).toEqual(rows);
    expect(rows.map((row) => row.split(' ')[1]).sort()).toEqual(['1', '2', '3']);
    for (const row of rows) {
      expect(row).toMatch(/^160000 [123] [0-9a-f]{40,64}$/);
    }
  });

  it('records an initialized checkout with unborn HEAD as unborn', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    await runGit(['checkout', '--orphan', 'fresh'], { cwd: sub });

    const result = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(result.identities[0].subHead).toBe('unborn');
  });

  it('fails closed when the parent repository cannot be read', async () => {
    await expect(
      readReviewSubmoduleIdentity(path.join(workRoot, 'no-such-repo'), ['vendor/lib']),
    ).rejects.toThrow();
  });
});

async function setupNestedChain(levels: number): Promise<{ parent: string; innermost: string }> {
  let upstream = path.join(workRoot, `chain-l${levels}`);
  await initRepo(upstream);
  await fs.writeFile(path.join(upstream, 'leaf.txt'), 'leaf-v1\n');
  await runGit(['add', 'leaf.txt'], { cwd: upstream });
  await runGit(['commit', '--no-gpg-sign', '-m', 'leaf seed'], { cwd: upstream });
  for (let i = levels - 1; i >= 1; i -= 1) {
    const repo = path.join(workRoot, `chain-l${i}`);
    await initRepo(repo);
    await fs.writeFile(path.join(repo, `file-l${i}.txt`), `l${i}\n`);
    await runGit(['add', '.'], { cwd: repo });
    await runGit(['commit', '--no-gpg-sign', '-m', `l${i} seed`], { cwd: repo });
    await runGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', upstream, 'child'], {
      cwd: repo,
    });
    await runGit(['commit', '--no-gpg-sign', '-m', 'add child'], { cwd: repo });
    upstream = repo;
  }
  const parent = path.join(workRoot, 'parent-nested');
  await initRepo(parent);
  await fs.writeFile(path.join(parent, 'root.txt'), 'root\n');
  await runGit(['add', 'root.txt'], { cwd: parent });
  await runGit(['commit', '--no-gpg-sign', '-m', 'parent seed'], { cwd: parent });
  await runGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', upstream, 'vendor/lib'], {
    cwd: parent,
  });
  await runGit(['commit', '--no-gpg-sign', '-m', 'add submodule'], { cwd: parent });
  await runGit(
    ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'],
    { cwd: parent },
  );
  const innermost = path.join(parent, 'vendor', 'lib', ...Array(levels - 1).fill('child'));
  return { parent, innermost };
}

describe('readReviewSubmoduleIdentity 嵌套递归 (#2463 维护者 review)', () => {
  it('binds nested submodule content: an innermost edit changes the outer manifest', async () => {
    const { parent, innermost } = await setupNestedChain(2);
    parentPath = parent;
    const leaf = path.join(innermost, 'leaf.txt');

    await fs.writeFile(leaf, 'leaf-vA\n');
    const withEditA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    await fs.writeFile(leaf, 'leaf-vB\n');
    const withEditB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(withEditA.identities).toHaveLength(1);
    expect(withEditA.identities[0].nested).toHaveLength(1);
    expect(withEditA.identities[0].nested[0].path).toBe('child');
    expect(withEditA.identities[0].nested[0].dirtyContentFingerprint).not.toBeNull();
    expect(withEditA.hashedContent).toBe(true);
    expect(withEditB.identities).not.toEqual(withEditA.identities);
  });

  it('fails closed when the dirty chain nests deeper than the recursion cap', async () => {
    const { parent, innermost } = await setupNestedChain(6);
    parentPath = parent;
    await fs.writeFile(path.join(innermost, 'leaf.txt'), 'leaf-dirty\n');

    await expect(readReviewSubmoduleIdentity(parentPath, ['vendor/lib'])).rejects.toThrow(
      /nested deeper than 5/,
    );
  });
});

describe('readReviewSubmoduleIdentity 路径边界 (#2463 review)', () => {
  it.skipIf(process.platform === 'win32')(
    'binds a submodule whose directory name ends with a space (no path trim)',
    async () => {
      const upstream = path.join(workRoot, 'lib-upstream-sp');
      await initRepo(upstream);
      await fs.writeFile(path.join(upstream, 'inner.txt'), 'inner-v1\n');
      await runGit(['add', 'inner.txt'], { cwd: upstream });
      await runGit(['commit', '--no-gpg-sign', '-m', 'inner seed'], { cwd: upstream });

      const parent = path.join(workRoot, 'parent-space');
      await initRepo(parent);
      await fs.writeFile(path.join(parent, 'root.txt'), 'root\n');
      await runGit(['add', 'root.txt'], { cwd: parent });
      await runGit(['commit', '--no-gpg-sign', '-m', 'parent seed'], { cwd: parent });
      await runGit(
        ['-c', 'protocol.file.allow=always', 'submodule', 'add', upstream, 'vendor/lib '],
        { cwd: parent },
      );
      await runGit(['commit', '--no-gpg-sign', '-m', 'add submodule'], { cwd: parent });
      const sub = path.join(parent, 'vendor', 'lib ');
      await configureRepo(sub);
      await fs.writeFile(path.join(sub, 'inner.txt'), 'inner-dirty\n');

      const result = await readReviewSubmoduleIdentity(parent, ['vendor/lib ']);
      expect(result.identities).toHaveLength(1);
      expect(result.identities[0].subHead).not.toBe('uninitialized');
      expect(result.identities[0].dirtyContentFingerprint).not.toBeNull();
    },
  );
});

describe('readReviewSubmoduleIdentity 路径边界:尾随回车 (#2463 review)', () => {
  it.skipIf(process.platform === 'win32')(
    'binds a submodule whose directory name ends with a carriage return',
    async () => {
      const upstream = path.join(workRoot, 'lib-upstream-cr');
      await initRepo(upstream);
      await fs.writeFile(path.join(upstream, 'inner.txt'), 'inner-v1\n');
      await runGit(['add', 'inner.txt'], { cwd: upstream });
      await runGit(['commit', '--no-gpg-sign', '-m', 'inner seed'], { cwd: upstream });
      const { stdout: headOut } = await runGit(['rev-parse', 'HEAD'], { cwd: upstream });
      const innerHead = headOut.trim();

      const parent = path.join(workRoot, 'parent-cr');
      await initRepo(parent);
      await fs.writeFile(path.join(parent, 'root.txt'), 'root\n');
      await runGit(['add', 'root.txt'], { cwd: parent });
      await runGit(['commit', '--no-gpg-sign', '-m', 'parent seed'], { cwd: parent });
      const subName = 'vendor/lib\r';
      const sub = path.join(parent, 'vendor', 'lib\r');
      await runGit(['clone', upstream, sub], { cwd: parent });
      await configureRepo(sub);
      await runGit(['update-index', '--add', '--cacheinfo', `160000,${innerHead},${subName}`], {
        cwd: parent,
      });
      await fs.writeFile(path.join(sub, 'inner.txt'), 'inner-dirty\n');

      const result = await readReviewSubmoduleIdentity(parent, [subName]);
      expect(result.identities).toHaveLength(1);
      expect(result.identities[0].subHead).not.toBe('uninitialized');
      expect(result.identities[0].dirtyContentFingerprint).not.toBeNull();
    },
  );
});

describe('readReviewSubmoduleIdentity 无身份目录 (#2463 review)', () => {
  it('fails closed when the gitlink path is a non-empty plain directory without git identity', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    await fs.rm(sub, { recursive: true, force: true });
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, 'arbitrary.txt'), 'not-a-repo\n');

    await expect(readReviewSubmoduleIdentity(parentPath, ['vendor/lib'])).rejects.toThrow(
      /no git identity but is not empty/,
    );
  });

  it('still records an empty deinit-style directory as uninitialized', async () => {
    const { parent, sub } = await setupParentWithSubmodule();
    parentPath = parent;
    await fs.rm(sub, { recursive: true, force: true });
    await fs.mkdir(sub, { recursive: true });

    const result = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(result.identities[0].subHead).toBe('uninitialized');
  });
});

describe('readReviewSubmoduleIdentity ignore 配置 (#2463 review)', () => {
  it('binds nested dirty content even when submodule.ignore=all is configured', async () => {
    const { parent, innermost } = await setupNestedChain(2);
    parentPath = parent;
    const outerSub = path.join(parent, 'vendor', 'lib');
    await runGit(['config', 'submodule.child.ignore', 'all'], { cwd: outerSub });
    const leaf = path.join(innermost, 'leaf.txt');

    await fs.writeFile(leaf, 'leaf-vA\n');
    const withEditA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    await fs.writeFile(leaf, 'leaf-vB\n');
    const withEditB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(withEditA.identities[0].nested).toHaveLength(1);
    expect(withEditB.identities).not.toEqual(withEditA.identities);
  });
});

describe('readReviewSubmoduleIdentity index 已删的嵌套 gitlink (#2463 review)', () => {
  it('binds a nested checkout whose gitlink was removed from the index (git rm --cached)', async () => {
    const { parent, innermost } = await setupNestedChain(2);
    parentPath = parent;
    const outerSub = path.join(parent, 'vendor', 'lib');
    await runGit(['rm', '--cached', 'child'], { cwd: outerSub });
    await fs.writeFile(path.join(innermost, 'leaf.txt'), 'leaf-dirty\n');

    const result = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    expect(result.identities).toHaveLength(1);
    const nested = result.identities[0].nested;
    expect(nested).toHaveLength(1);
    expect(nested[0].path).toBe('child');
    expect(nested[0].indexRecord).toBe('absent');
    expect(nested[0].subHead).not.toBe('uninitialized');
  });
});

describe('readReviewSubmoduleIdentity intent-to-add 状态绑定 (#2463 review)', () => {
  it('distinguishes an intent-to-add file from the same bytes after git reset', async () => {
    const { parent, innermost } = await setupNestedChain(1);
    parentPath = parent;
    const newFile = path.join(innermost, 'new.txt');
    await fs.writeFile(newFile, 'same-bytes\n');

    await runGit(['add', '-N', 'new.txt'], { cwd: innermost });
    const withIntentToAdd = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
    await runGit(['reset', '--', 'new.txt'], { cwd: innermost });
    const afterReset = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

    expect(afterReset.identities[0].dirtyContentFingerprint).toBe(
      withIntentToAdd.identities[0].dirtyContentFingerprint,
    );
    expect(afterReset.identities).not.toEqual(withIntentToAdd.identities);
    expect(withIntentToAdd.identities[0].statusRecords).toContain(' A new.txt');
    expect(afterReset.identities[0].statusRecords).toContain('?? new.txt');
  });
});

describe('子仓 symlink 按链接文本绑定 (#2463 review)', () => {
  it.skipIf(!canLinkFile)(
    'binds a dirty submodule symlink pointing outside the sub without aborting',
    async () => {
      const { parent, innermost } = await setupNestedChain(1);
      parentPath = parent;
      const link = path.join(innermost, 'escape-link');
      await fs.symlink('../outside-a', link);

      const withTargetA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
      await fs.unlink(link);
      await fs.symlink('../outside-b', link);
      const withTargetB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

      expect(withTargetA.identities).toHaveLength(1);
      expect(withTargetB.identities).not.toEqual(withTargetA.identities);
    },
  );

  it.skipIf(!canLinkFile)(
    'binds a gitlink replaced by an outside-pointing symlink (typechange) without aborting',
    async () => {
      const { parent } = await setupNestedChain(1);
      parentPath = parent;
      const subDir = path.join(parent, 'vendor', 'lib');
      await fs.rm(subDir, { recursive: true, force: true });
      await fs.symlink('../outside-a', subDir);

      const withTargetA = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);
      await fs.unlink(subDir);
      await fs.symlink('../outside-b', subDir);
      const withTargetB = await readReviewSubmoduleIdentity(parentPath, ['vendor/lib']);

      expect(withTargetA.identities[0].subHead).toBe('typechange');
      expect(withTargetB.identities).not.toEqual(withTargetA.identities);
    },
  );

  it(
    'fails closed when a symlinked ancestor resolves the sub outside the parent repo',
    async () => {
      const { parent } = await setupNestedChain(1);
      parentPath = parent;
      const escapeRoot = path.join(workRoot, 'escape-root');
      const escapeCheckout = path.join(escapeRoot, 'lib');
      await initRepo(escapeCheckout);
      await fs.writeFile(path.join(escapeCheckout, 'evil.txt'), 'outside\n');
      await runGit(['add', 'evil.txt'], { cwd: escapeCheckout });
      await runGit(['commit', '--no-gpg-sign', '-m', 'outside seed'], { cwd: escapeCheckout });

      await fs.rm(path.join(parent, 'vendor'), { recursive: true, force: true });
      await fs.symlink(
        escapeRoot,
        path.join(parent, 'vendor'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      await expect(
        readReviewSubmoduleIdentity(parentPath, ['vendor/lib']),
      ).rejects.toBeInstanceOf(ReviewSubmoduleIdentityError);
    },
  );
});

describe('顶层 readStatus 的 --ignore-submodules=none (#2463 维护者 review)', () => {
  it('keeps an ignore=all submodule with untracked-only content visible in top-level status', async () => {
    const { parent } = await setupNestedChain(1);
    parentPath = parent;
    await runGit(['config', 'submodule.vendor/lib.ignore', 'all'], { cwd: parent });
    await fs.writeFile(path.join(parent, 'vendor', 'lib', 'untracked.txt'), 'u\n');

    const scope: ReviewScope = {
      sessionId: 's-status',
      workdir: parent,
      worktreePath: parent,
      workingDir: parent,
      repoRoot: parent,
      branch: null,
      headOid: null,
      isDetached: false,
      isUnborn: false,
      source: 'worktree',
      aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
      disabledReason: null,
      disabledMessage: null,
      resolutionChain: [],
    };
    const status = await readStatus(scope);

    const entry = status.files.find((file) => file.path === 'vendor/lib');
    expect(entry).toBeTruthy();
    expect(entry?.isSubmodule).toBe(true);
    expect(entry?.worktreeStatus).toBe('modified');
  });
});
