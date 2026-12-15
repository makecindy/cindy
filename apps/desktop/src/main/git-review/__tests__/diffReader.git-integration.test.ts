import { promises as fs } from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

const parseGitDiffSpy = vi.hoisted(() => vi.fn());

vi.mock('../diffParser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diffParser.js')>();
  parseGitDiffSpy.mockImplementation(actual.parseGitDiff);
  return {
    ...actual,
    parseGitDiff: parseGitDiffSpy,
  };
});

import { TestDirectoryTemplate } from '../../../test/vitest/testDirectoryTemplate';
import { runGit, withGitReviewDispatchCheck } from '../gitRunner';
import { readReviewFileDiff } from '../readCore';
import { readStatus } from '../statusReader';
import { mapWithConcurrency, readCappedFileDiff, readDiffs, readDiffSummaryEntries, readFileDiff } from '../diffReader';
import type { ReviewScope } from '../types';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { resolveReviewScope, withSessionReviewRowSnapshot, withSessionReviewWorkspace } from '../scopeResolver';

let repoPath: string;

const repoTemplate = new TestDirectoryTemplate('xdt-git-review-diff-', async (dir) => {
  await runGit(['init'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@xdt.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'XDT Test'], { cwd: dir });
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'seed.txt'), 'seed\n');
  await runGit(['add', 'seed.txt'], { cwd: dir });
  await runGit(['commit', '--no-gpg-sign', '-m', 'seed'], { cwd: dir });
});

async function tryCreateFileSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') return false;
    throw err;
  }
}

function scope(): ReviewScope {
  return {
    sessionId: 's1',
    workdir: repoPath,
    worktreePath: repoPath,
    workingDir: repoPath,
    repoRoot: repoPath,
    branch: 'main',
    headOid: null,
    isDetached: false,
    isUnborn: false,
    source: 'worktree',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
}

beforeEach(async () => {
  repoPath = await repoTemplate.createCopy();
});

afterEach(async () => {
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

afterAll(async () => {
  await repoTemplate.dispose();
});

describe('git-review diffReader', () => {
  it('returns the same staged and unstaged sibling edits for the guest and owner of an aliased shared subdirectory', async (ctx) => {
    const alias = repoPath + '-alias';
    await fs.symlink(repoPath, alias, process.platform === 'win32' ? 'junction' : 'dir');
    ctx.onTestFinished(() => fs.unlink(alias));
    await fs.mkdir(path.join(repoPath, 'shared'));
    const workdir = path.join(alias, 'shared');
    const physicalRoot = await fs.realpath(repoPath);
    const row = { id: 's1', workingDir: workdir, remoteHostId: null, worktreePath: path.join(repoPath, 'removed-worktree') };
    const read = () => withSessionReviewRowSnapshot(row, async () => {
      const resolved = await resolveReviewScope('s1');
      expect(await fs.realpath(resolved.repoRoot!)).toBe(physicalRoot);
      return readDiffs(resolved, await readStatus(resolved));
    });
    const guest = () => runDeviceLinkInvokeContext({
      controllerDeviceId: 'guest', channel: 'git-review:remote-op',
      sharedTask: { author: { sessionId: 's1', sharedTaskId: 'share', accountId: 'guest', memberId: 'member',
        displayName: 'Guest' }, isCurrent: () => true, authorize: () => true },
    }, read);
    const file = path.join(repoPath, 'seed.txt');
    await fs.writeFile(file, 'stage\n');
    await runGit(['add', 'seed.txt'], { cwd: repoPath });
    await fs.writeFile(file, 'terminal\n');
    const owner = await withSessionReviewWorkspace('s1', workdir, read);
    expect(owner.staged[0]?.rawPatch).toContain('+stage');
    expect(owner.unstaged[0]?.rawPatch).toContain('+terminal');
    expect(await guest()).toEqual(owner);
    await runGit(['restore', '--source=HEAD', '--staged', '--worktree', '--', 'seed.txt'], { cwd: repoPath });
    expect(await guest()).toMatchObject({ staged: [], unstaged: [] });
  });

  it('keeps conflict notices out of adjacent patches without losing edits at the conflicted path', async () => {
    const cwd = repoPath;
    const base = (await runGit(['rev-parse', 'HEAD:seed.txt'], { cwd })).stdout.trim();
    const ours = (await runGit(['hash-object', '-w', '--stdin'], { cwd, stdin: 'ours\n' })).stdout.trim();
    await runGit(['update-index', '--index-info'], {
      cwd,
      stdin: '100644 ' + base + ' 1\tz.txt\n100644 ' + ours + ' 2\tz.txt\n',
    });
    await fs.writeFile(path.join(cwd, 'z.txt'), 'edited\n');
    await fs.writeFile(path.join(cwd, 'seed.txt'), 'staged\n');
    await runGit(['add', 'seed.txt'], { cwd });
    await fs.writeFile(path.join(cwd, 'seed.txt'), 'unstaged\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);
    for (const source of ['staged', 'unstaged'] as const) {
      const single = await readFileDiff(scope(), source, status.files.find((file) => file.path === 'seed.txt')!);
      expect(diffs[source].find((file) => file.path === 'seed.txt')?.rawPatch).toBe(single.rawPatch);
    }
    expect(diffs.unstaged.find((file) => file.path === 'z.txt')?.rawPatch).toContain('+edited');
  });

  it('keeps staged file patches intact next to submodule summaries and a gitlink typechange', async () => {
    const cwd = repoPath;
    const files = ['plan b/normal.txt', 'q.txt'];
    await fs.mkdir(path.join(cwd, 'plan b'));
    for (const file of files) await fs.writeFile(path.join(cwd, file), 'added\n');
    await runGit(['add', '--', ...files], { cwd });
    await runGit(['config', 'diff.submodule', 'log'], { cwd });
    const head = (await runGit(['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    for (const file of ['r-module', 'seed.txt']) {
      await runGit(['update-index', '--add', '--cacheinfo', '160000,' + head + ',' + file], { cwd });
    }

    const status = await readStatus(scope());
    const { staged } = await readDiffs(scope(), status);
    for (const file of files) {
      const single = await readFileDiff(scope(), 'staged', status.files.find((entry) => entry.path === file)!);
      expect(staged.find((entry) => entry.path === file)).toMatchObject({ rawPatch: single.rawPatch, additions: 1 });
    }
  });

  it('reads untracked files through --no-index /dev/null', async () => {
    await fs.writeFile(path.join(repoPath, 'new file.txt'), 'hello\nworld\n');
    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    expect(diffs.unstaged[0]).toMatchObject({
      path: 'new file.txt',
      status: 'untracked',
      additions: 2,
      kind: 'text',
    });
  });

  it('expands untracked directories into file-level entries without trailing slashes', async () => {
    await fs.mkdir(path.join(repoPath, 'new-dir', 'nested'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'new-dir', 'a.txt'), 'alpha\n');
    await fs.writeFile(path.join(repoPath, 'new-dir', 'nested', 'b.txt'), 'beta\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    expect(status.files.filter((file) => file.isUntracked).map((file) => file.path).sort()).toEqual([
      'new-dir/a.txt',
      'new-dir/nested/b.txt',
    ]);
    expect(status.files.some((file) => file.path.endsWith('/'))).toBe(false);
    expect(diffs.unstaged.map((diff) => diff.path)).toEqual([
      'new-dir/a.txt',
      'new-dir/nested/b.txt',
    ]);
    expect(diffs.unstaged.every((diff) => diff.status === 'untracked')).toBe(true);
  });

  it('keeps untracked no-index patch paths repo-relative for portable git apply commands', async () => {
    const relPath = 'dir with space/new [file].txt';
    await fs.mkdir(path.dirname(path.join(repoPath, relPath)), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'dir with space/.keep'), 'tracked dir\n');
    await runGit(['add', 'dir with space/.keep'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'tracked dir'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, relPath), 'hello\nworld\n');
    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    const diff = diffs.unstaged[0];
    expect(diff).toMatchObject({
      path: relPath,
      status: 'untracked',
      additions: 2,
      kind: 'text',
    });
    expect(diff.rawPatch).toContain('--- /dev/null');
    expect(diff.rawPatch).toContain(`+++ b/${relPath}`);
    expect(diff.rawPatch).not.toContain(repoPath);
  });

  it('classifies worktree symlinks without probing the linked target content', async () => {
    const outsidePath = path.join(path.dirname(repoPath), `${path.basename(repoPath)}-large-target.txt`);
    await fs.writeFile(outsidePath, 'target\n');
    await fs.truncate(outsidePath, 80 * 1024 * 1024);
    const linked = await tryCreateFileSymlink(outsidePath, path.join(repoPath, 'link.txt'));
    if (!linked) {
      await fs.rm(outsidePath, { force: true });
      return;
    }

    try {
      const status = await readStatus(scope());
      const diffs = await readDiffs(scope(), status);
      const diff = diffs.unstaged.find((item) => item.path === 'link.txt');

      expect(diff).toMatchObject({
        path: 'link.txt',
        status: 'untracked',
        kind: 'text',
        isTooLarge: false,
      });
      expect(diff?.size).toBe(outsidePath.length);
      expect(diff?.rawPatch).toContain(`+${outsidePath.split(path.sep).join('/')}`);
    } finally {
      await fs.rm(outsidePath, { force: true });
    }
  });

  it('does not probe NUL bytes through symlinked directories outside the repo', async () => {
    await fs.mkdir(path.join(repoPath, 'tracked-dir'));
    await fs.writeFile(path.join(repoPath, 'tracked-dir', 'file.txt'), 'base\n');
    await runGit(['add', 'tracked-dir/file.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'tracked dir seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'tracked-dir', 'file.txt'), 'worktree\n');
    const staleStatus = await readStatus(scope());
    const staleFile = staleStatus.files.find((file) => file.path === 'tracked-dir/file.txt');
    if (!staleFile) throw new Error('missing stale tracked file');
    const outsideDir = path.join(path.dirname(repoPath), `${path.basename(repoPath)}-outside-binary`);
    await fs.mkdir(outsideDir);
    await fs.writeFile(path.join(outsideDir, 'file.txt'), Buffer.from([0, 1, 2, 3]));
    await fs.rm(path.join(repoPath, 'tracked-dir'), { recursive: true, force: true });
    const linked = await tryCreateFileSymlink(outsideDir, path.join(repoPath, 'tracked-dir'));
    if (!linked) {
      await fs.rm(outsideDir, { recursive: true, force: true });
      return;
    }

    try {
      const diff = await readFileDiff(scope(), 'unstaged', staleFile);

      expect(diff.kind).toBe('text');
      expect(diff.isBinary).toBe(false);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('does not count untracked text lines through symlinked directories outside the repo', async () => {
    await fs.mkdir(path.join(repoPath, 'new-dir'));
    await fs.writeFile(path.join(repoPath, 'new-dir', 'file.txt'), 'inside\n');
    const staleStatus = await readStatus(scope());
    const outsideDir = path.join(path.dirname(repoPath), `${path.basename(repoPath)}-outside-lines`);
    await fs.mkdir(outsideDir);
    await fs.writeFile(path.join(outsideDir, 'file.txt'), 'outside\nsecret\n');
    await fs.rm(path.join(repoPath, 'new-dir'), { recursive: true, force: true });
    const linked = await tryCreateFileSymlink(outsideDir, path.join(repoPath, 'new-dir'));
    if (!linked) {
      await fs.rm(outsideDir, { recursive: true, force: true });
      return;
    }

    try {
      const entries = await readDiffSummaryEntries(scope(), staleStatus, 'unstaged');
      const entry = entries.find((item) => item.path === 'new-dir/file.txt');

      expect(entry).toMatchObject({
        path: 'new-dir/file.txt',
        additions: 0,
      });
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('uses literal pathspecs for paths containing glob characters', async () => {
    await fs.writeFile(path.join(repoPath, 'a[1].txt'), 'base\n');
    await runGit(['add', 'a[1].txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'literal'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'a[1].txt'), 'changed\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    expect(diffs.unstaged[0].path).toBe('a[1].txt');
    expect(diffs.unstaged[0].deletions).toBe(1);
    expect(diffs.unstaged[0].additions).toBe(1);
  });

  it('classifies merge=binary attributes as binary', async () => {
    await fs.writeFile(path.join(repoPath, '.gitattributes'), '*.bin merge=binary\n');
    await fs.writeFile(path.join(repoPath, 'asset.bin'), 'before\n');
    await runGit(['add', '.gitattributes', 'asset.bin'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'binary attr'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'asset.bin'), 'after\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    expect(diffs.unstaged[0]).toMatchObject({ path: 'asset.bin', kind: 'binary', isBinary: true });
  });

  it('uses source-specific statuses for staged-added files modified again in the worktree', async () => {
    await fs.writeFile(path.join(repoPath, 'asset.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await runGit(['add', 'asset.png'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'asset.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);
    const staged = diffs.staged.find((diff) => diff.path === 'asset.png');
    const unstaged = diffs.unstaged.find((diff) => diff.path === 'asset.png');

    expect(staged).toMatchObject({
      path: 'asset.png',
      source: 'staged',
      status: 'added',
      kind: 'binary',
      isBinary: true,
    });
    expect(unstaged).toMatchObject({
      path: 'asset.png',
      source: 'unstaged',
      status: 'modified',
      kind: 'binary',
      isBinary: true,
    });
  });

  it('classifies exact merge=binary attributes in the single-file lazy path without path-name false positives', async () => {
    await fs.writeFile(path.join(repoPath, '.gitattributes'), 'foo.txt merge=binary\n');
    await fs.writeFile(path.join(repoPath, 'foo.txt'), 'before\n');
    await fs.writeFile(path.join(repoPath, 'binary'), 'plain before\n');
    await runGit(['add', '.gitattributes', 'foo.txt', 'binary'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'exact binary attr'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'foo.txt'), 'after\n');
    await fs.writeFile(path.join(repoPath, 'binary'), 'plain after\n');

    const status = await readStatus(scope());
    const foo = await readCappedFileDiff(scope(), status, 'unstaged', {
      path: 'foo.txt',
      oldPath: null,
    });
    const plain = await readCappedFileDiff(scope(), status, 'unstaged', {
      path: 'binary',
      oldPath: null,
    });

    expect(foo).toMatchObject({ path: 'foo.txt', kind: 'binary', isBinary: true });
    expect(plain).toMatchObject({ path: 'binary', kind: 'text', isBinary: false });
    expect(plain?.rawPatch).toContain('+plain after');
  });

  it('classifies staged files by index blob size rather than later worktree edits', async () => {
    await fs.writeFile(path.join(repoPath, 'staged-size.txt'), 'base\n');
    await runGit(['add', 'staged-size.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'staged size seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'staged-size.txt'), 'small staged\n');
    await runGit(['add', 'staged-size.txt'], { cwd: repoPath });
    await fs.truncate(path.join(repoPath, 'staged-size.txt'), 80 * 1024 * 1024);

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);
    const staged = diffs.staged.find((diff) => diff.path === 'staged-size.txt');

    expect(staged).toMatchObject({
      path: 'staged-size.txt',
      source: 'staged',
      kind: 'text',
      isTooLarge: false,
      size: 'small staged\n'.length,
    });
    expect(staged?.rawPatch).toContain('+small staged');
    expect(diffs.capped?.unstaged).toMatchObject({
      reason: 'changed-bytes',
      stats: { fileCount: 1 },
    });
  });

  it.skipIf(process.platform === 'win32')('falls back to a single-path index size lookup for staged paths containing line breaks', async () => {
    const weirdPath = 'line\nbreak.txt';
    await fs.writeFile(path.join(repoPath, weirdPath), 'base\n');
    await runGit(['add', weirdPath], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'line break path seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, weirdPath), 'staged content is longer\n');
    await runGit(['add', weirdPath], { cwd: repoPath });

    const status = await readStatus(scope());
    const entries = await readDiffSummaryEntries(scope(), status, 'staged');
    const entry = entries.find((item) => item.path === weirdPath);

    expect(entry).toMatchObject({
      path: weirdPath,
      changedBytes: 'staged content is longer\n'.length,
    });
  });

  it('preserves oldPath metadata for staged renames', async () => {
    await fs.writeFile(path.join(repoPath, 'old.txt'), 'same\n');
    await runGit(['add', 'old.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'rename seed'], { cwd: repoPath });
    await runGit(['mv', 'old.txt', 'new.txt'], { cwd: repoPath });

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    expect(diffs.staged[0]).toMatchObject({
      path: 'new.txt',
      oldPath: 'old.txt',
      status: 'renamed',
    });
  });

  it('preserves bulk metadata for pure and modified staged renames independent of git config', async () => {
    await runGit(['config', 'diff.renames', 'false'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'old-r100.txt'), 'same\n');
    await fs.writeFile(path.join(repoPath, 'old-r9x.txt'), 'one\ntwo\nthree\n');
    await runGit(['add', 'old-r100.txt', 'old-r9x.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'rename fixtures'], { cwd: repoPath });
    await runGit(['mv', 'old-r100.txt', 'new-r100.txt'], { cwd: repoPath });
    await runGit(['mv', 'old-r9x.txt', 'new-r9x.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'new-r9x.txt'), 'one\nTWO\nthree\n');
    await runGit(['add', '-A'], { cwd: repoPath });

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);
    const pureRename = diffs.staged.find((diff) => diff.path === 'new-r100.txt');
    const modifiedRename = diffs.staged.find((diff) => diff.path === 'new-r9x.txt');

    expect(pureRename).toMatchObject({
      path: 'new-r100.txt',
      oldPath: 'old-r100.txt',
      status: 'renamed',
    });
    expect(modifiedRename).toMatchObject({
      path: 'new-r9x.txt',
      oldPath: 'old-r9x.txt',
      status: 'renamed',
      additions: 1,
      deletions: 1,
    });
    expect(modifiedRename?.rawPatch).toContain('rename from old-r9x.txt');
    expect(modifiedRename?.rawPatch).toContain('+TWO');
  });

  it('reads whitespace-only modified files as empty text diffs when ignoreWhitespace is enabled', async () => {
    await fs.writeFile(path.join(repoPath, 'space.txt'), 'alpha\nbeta\n');
    await runGit(['add', 'space.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'space seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'space.txt'), 'alpha   \nbeta\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status, { ignoreWhitespace: true });

    expect(diffs.unstaged[0]).toMatchObject({
      path: 'space.txt',
      status: 'modified',
      kind: 'text',
      additions: 0,
      deletions: 0,
      hunks: [],
      rawPatch: '',
    });
  });

  it('keeps later patches aligned when ignoreWhitespace drops a whitespace-only patch section', async () => {
    await fs.writeFile(path.join(repoPath, 'a-space.txt'), 'alpha\n');
    await fs.writeFile(path.join(repoPath, 'b-next.txt'), 'beta\n');
    await runGit(['add', 'a-space.txt', 'b-next.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'whitespace alignment seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'a-space.txt'), 'alpha   \n');
    await fs.writeFile(path.join(repoPath, 'b-next.txt'), 'BETA\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status, { ignoreWhitespace: true });
    const whitespaceOnly = diffs.unstaged.find((diff) => diff.path === 'a-space.txt');
    const substantive = diffs.unstaged.find((diff) => diff.path === 'b-next.txt');

    expect(whitespaceOnly).toMatchObject({
      path: 'a-space.txt',
      additions: 0,
      deletions: 0,
      hunks: [],
      rawPatch: '',
    });
    expect(substantive).toMatchObject({
      path: 'b-next.txt',
      additions: 1,
      deletions: 1,
    });
    expect(substantive?.rawPatch).toContain('+BETA');
    expect(substantive?.rawPatch).not.toContain('a-space.txt');
  });

  it('keeps whitespace-filtered patches aligned with single reads under custom diff prefixes', async () => {
    const cwd = repoPath;
    const file = 'plan b/normal.txt';
    await runGit(['config', 'diff.srcPrefix', 'old/'], { cwd });
    await runGit(['config', 'diff.dstPrefix', 'new/'], { cwd });
    await fs.mkdir(path.join(cwd, 'plan b'));
    await fs.writeFile(path.join(cwd, file), 'added\n');
    await fs.writeFile(path.join(cwd, 'seed.txt'), 'seed  \n');
    await runGit(['add', '--', file, 'seed.txt'], { cwd });
    await fs.writeFile(path.join(cwd, file), 'edited\n');
    await fs.writeFile(path.join(cwd, 'seed.txt'), 'seed   \n');

    const status = await readStatus(scope());
    const options = { ignoreWhitespace: true };
    const diffs = await readDiffs(scope(), status, options);
    for (const source of ['staged', 'unstaged'] as const) {
      const single = await readFileDiff(scope(), source, status.files.find((entry) => entry.path === file)!, options);
      expect(single.rawPatch).toContain('diff --git a/plan b/normal.txt b/plan b/normal.txt\n');
      expect(diffs[source].find((entry) => entry.path === file)).toMatchObject({ rawPatch: single.rawPatch, additions: 1 });
      expect(diffs[source].find((entry) => entry.path === 'seed.txt')?.rawPatch).toBe('');
    }
  });

  it('keeps only substantive hunks for mixed whitespace and content changes when ignoreWhitespace is enabled', async () => {
    await fs.writeFile(path.join(repoPath, 'mixed.txt'), 'alpha\nbeta\ngamma\n');
    await runGit(['add', 'mixed.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'mixed seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'mixed.txt'), 'alpha   \nBETA\ngamma\n');

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status, { ignoreWhitespace: true });

    const diff = diffs.unstaged[0];
    expect(diff).toMatchObject({
      path: 'mixed.txt',
      additions: 1,
      deletions: 1,
      kind: 'text',
    });
    expect(diff.rawPatch).toContain('+BETA');
    expect(diff.rawPatch).not.toContain('+alpha   ');
    expect(diff.rawPatch).not.toContain('-alpha');
  });

  it('limits concurrent async work for untracked and classification helpers', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await mapWithConcurrency(Array.from({ length: 20 }, (_, index) => index), 8, async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return item * 2;
    });

    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(results).toEqual(Array.from({ length: 20 }, (_, index) => index * 2));
  });

  it('returns capped summary data for large unstaged worktree diffs', async () => {
    const bulkDir = path.join(repoPath, 'bulk');
    await fs.mkdir(bulkDir);
    await Promise.all(Array.from({ length: 129 }, (_, index) =>
      fs.writeFile(path.join(bulkDir, `file-${index}.txt`), `${index}\n`),
    ));

    const status = await readStatus(scope());
    const diffs = await readDiffs(scope(), status);

    expect(diffs.unstaged).toEqual([]);
    expect(diffs.capped?.unstaged).toMatchObject({
      reason: 'file-count',
      stats: {
        fileCount: 129,
        totalChangedLines: 129,
      },
    });
    expect(diffs.capped?.unstaged?.files[0]).toMatchObject({
      source: 'unstaged',
      id: 'unstaged:bulk/file-0.txt',
      path: 'bulk/file-0.txt',
      status: 'untracked',
      additions: 1,
    });
  });

  it('returns a too-large single-file card diff when capped lazy loading exceeds the file byte limit', async () => {
    await fs.writeFile(path.join(repoPath, 'huge.txt'), 'small\n');
    await runGit(['add', 'huge.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'huge seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'huge.txt'), `${'x'.repeat(3 * 1024 * 1024 + 1)}\n`);

    const status = await readStatus(scope());
    const diff = await readCappedFileDiff(scope(), status, 'unstaged', {
      path: 'huge.txt',
      oldPath: null,
    });

    expect(diff).toMatchObject({
      path: 'huge.txt',
      kind: 'too-large',
      isTooLarge: true,
      hunks: [],
    });
  });

  it('deduplicates numstat, index size, and merge-attr spawns in readDiffs without probing numstat on untracked files', async () => {
    await fs.writeFile(path.join(repoPath, 'staged.txt'), 's0\n');
    await fs.writeFile(path.join(repoPath, 'staged-del.txt'), 'gone\n');
    await fs.writeFile(path.join(repoPath, 'unstaged.txt'), 'u0\n');
    await runGit(['add', 'staged.txt', 'staged-del.txt', 'unstaged.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'dedup fixtures'], { cwd: repoPath });

    await fs.writeFile(path.join(repoPath, 'staged.txt'), 's1\n');
    await runGit(['add', 'staged.txt'], { cwd: repoPath });
    await runGit(['rm', 'staged-del.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'unstaged.txt'), 'u1\n');
    await fs.writeFile(path.join(repoPath, 'untracked.txt'), 'new text\n');
    await fs.writeFile(path.join(repoPath, 'untracked.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const status = await readStatus(scope());
    const dispatched: string[][] = [];
    const diffs = await withGitReviewDispatchCheck(
      (_cwd, args) => dispatched.push([...args]),
      () => readDiffs(scope(), status),
    );

    const numstatCalls = dispatched.filter((args) => args[0] === 'diff' && args.includes('--numstat'));
    const lsFilesCalls = dispatched.filter((args) => args[0] === 'ls-files');
    const checkAttrCalls = dispatched.filter((args) => args[0] === 'check-attr');
    const catFileCalls = dispatched.filter((args) => args[0] === 'cat-file');

    expect(numstatCalls).toHaveLength(2);
    expect(numstatCalls.some((args) => args.some((arg) => arg.includes('untracked')))).toBe(false);
    expect(lsFilesCalls).toHaveLength(0);
    expect(checkAttrCalls).toHaveLength(1);
    expect(catFileCalls).toHaveLength(1);
    expect(diffs.staged.find((item) => item.path === 'staged.txt')).toMatchObject({ kind: 'text', additions: 1, deletions: 1 });
    expect(diffs.staged.find((item) => item.path === 'staged-del.txt')).toMatchObject({ kind: 'text', status: 'deleted', size: null });
    expect(diffs.unstaged.find((item) => item.path === 'unstaged.txt')).toMatchObject({ kind: 'text', additions: 1, deletions: 1 });
    expect(diffs.unstaged.find((item) => item.path === 'untracked.txt')).toMatchObject({ kind: 'text', status: 'untracked', additions: 1 });
    expect(diffs.unstaged.find((item) => item.path === 'untracked.bin')).toMatchObject({ kind: 'binary', isBinary: true, status: 'untracked' });
  });

  it('bounds readReviewFileDiff git spawns to at most 4 for tracked modified, renamed, and binary-renamed files', async () => {
    await fs.writeFile(path.join(repoPath, 'staged.txt'), 's0\n');
    await fs.writeFile(path.join(repoPath, 'unstaged.txt'), 'u0\n');
    await fs.writeFile(path.join(repoPath, 'old-rename.txt'), 'rename body\n');
    await fs.writeFile(path.join(repoPath, 'old-bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    await runGit(['add', '-A'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'single file tracked fixtures'], { cwd: repoPath });

    await fs.writeFile(path.join(repoPath, 'staged.txt'), 's1\n');
    await runGit(['add', 'staged.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'unstaged.txt'), 'u1\n');
    await runGit(['mv', 'old-rename.txt', 'new-rename.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'new-rename.txt'), 'rename body\nmore\n');
    await runGit(['add', 'new-rename.txt'], { cwd: repoPath });
    await runGit(['mv', 'old-bin.dat', 'new-bin.dat'], { cwd: repoPath });

    const baseScope = scope();
    const fullStatus = await readStatus(baseScope);
    const fullDiffs = await readDiffs(baseScope, fullStatus);
    const readStatusSpy = vi.fn(readStatus);
    const deps = { resolveScope: async () => baseScope, readStatus: readStatusSpy };

    const measure = async (request: { source: 'staged' | 'unstaged'; path: string; oldPath?: string | null }) => {
      const dispatched: string[][] = [];
      const data = await withGitReviewDispatchCheck(
        (_cwd, args) => dispatched.push([...args]),
        () => readReviewFileDiff('s1', {
          source: request.source,
          path: request.path,
          oldPath: request.oldPath ?? null,
          commitOid: null,
          branchBaseRef: null,
        }, deps),
      );
      return { data, dispatched };
    };

    const stagedRes = await measure({ source: 'staged', path: 'staged.txt' });
    expect(stagedRes.dispatched.length).toBeLessThanOrEqual(4);
    expect(stagedRes.data.diff).toEqual(fullDiffs.staged.find((item) => item.path === 'staged.txt'));

    const unstagedRes = await measure({ source: 'unstaged', path: 'unstaged.txt' });
    expect(unstagedRes.dispatched.length).toBeLessThanOrEqual(4);
    expect(unstagedRes.dispatched.find((args) => args[0] === 'status')).toContain(':(top,literal)unstaged.txt');
    expect(unstagedRes.dispatched.find((args) => args[0] === 'diff' && args.includes('--numstat'))).toContain(':(top,literal)unstaged.txt');
    expect(unstagedRes.data.diff).toEqual(fullDiffs.unstaged.find((item) => item.path === 'unstaged.txt'));

    const renameRes = await measure({ source: 'staged', path: 'new-rename.txt', oldPath: 'old-rename.txt' });
    expect(renameRes.dispatched.length).toBeLessThanOrEqual(4);
    expect(renameRes.data.diff).toEqual(fullDiffs.staged.find((item) => item.path === 'new-rename.txt'));

    const binRenameRes = await measure({ source: 'staged', path: 'new-bin.dat', oldPath: 'old-bin.dat' });
    expect(binRenameRes.dispatched.length).toBeLessThanOrEqual(4);
    expect(binRenameRes.data.diff).toMatchObject({ path: 'new-bin.dat', oldPath: 'old-bin.dat', kind: 'binary', isBinary: true });

    expect(readStatusSpy).not.toHaveBeenCalled();
  });

  it('bounds readReviewFileDiff git spawns for deleted, untracked text/binary, and clean files without numstat on untracked', async () => {
    await fs.writeFile(path.join(repoPath, 'del-staged.txt'), 'bye staged\n');
    await fs.writeFile(path.join(repoPath, 'del-unstaged.txt'), 'bye unstaged\n');
    await runGit(['add', '-A'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'single file delete fixtures'], { cwd: repoPath });

    await runGit(['rm', 'del-staged.txt'], { cwd: repoPath });
    await fs.rm(path.join(repoPath, 'del-unstaged.txt'));
    await fs.writeFile(path.join(repoPath, 'untracked-text.txt'), 'alpha\nbeta\n');
    await fs.writeFile(path.join(repoPath, 'untracked-bin.dat'), Buffer.from([0x00, 0xff, 0x10]));

    const baseScope = scope();
    const fullStatus = await readStatus(baseScope);
    const fullDiffs = await readDiffs(baseScope, fullStatus);
    const readStatusSpy = vi.fn(readStatus);
    const deps = { resolveScope: async () => baseScope, readStatus: readStatusSpy };

    const measure = async (request: { source: 'staged' | 'unstaged'; path: string; oldPath?: string | null }) => {
      const dispatched: string[][] = [];
      const data = await withGitReviewDispatchCheck(
        (_cwd, args) => dispatched.push([...args]),
        () => readReviewFileDiff('s1', {
          source: request.source,
          path: request.path,
          oldPath: request.oldPath ?? null,
          commitOid: null,
          branchBaseRef: null,
        }, deps),
      );
      return { data, dispatched };
    };

    const delStagedRes = await measure({ source: 'staged', path: 'del-staged.txt' });
    expect(delStagedRes.dispatched.length).toBeLessThanOrEqual(4);
    expect(delStagedRes.data.diff).toEqual(fullDiffs.staged.find((item) => item.path === 'del-staged.txt'));

    const delUnstagedRes = await measure({ source: 'unstaged', path: 'del-unstaged.txt' });
    expect(delUnstagedRes.dispatched.length).toBeLessThanOrEqual(4);
    expect(delUnstagedRes.data.diff).toEqual(fullDiffs.unstaged.find((item) => item.path === 'del-unstaged.txt'));

    const untrackedTextRes = await measure({ source: 'unstaged', path: 'untracked-text.txt' });
    expect(untrackedTextRes.dispatched.length).toBeLessThanOrEqual(3);
    expect(untrackedTextRes.dispatched.some((args) => args[0] === 'diff' && args.includes('--numstat'))).toBe(false);
    expect(untrackedTextRes.data.diff).toEqual(fullDiffs.unstaged.find((item) => item.path === 'untracked-text.txt'));

    const untrackedBinRes = await measure({ source: 'unstaged', path: 'untracked-bin.dat' });
    expect(untrackedBinRes.dispatched.length).toBeLessThanOrEqual(2);
    expect(untrackedBinRes.dispatched.some((args) => args[0] === 'diff' && args.includes('--numstat'))).toBe(false);
    expect(untrackedBinRes.data.diff).toMatchObject({ path: 'untracked-bin.dat', kind: 'binary', isBinary: true });

    const cleanRes = await measure({ source: 'unstaged', path: 'seed.txt' });
    expect(cleanRes.dispatched).toHaveLength(1);
    expect(cleanRes.data.diff).toBeNull();

    expect(readStatusSpy).not.toHaveBeenCalled();
  });

  it('preserves staged rename detection in readReviewFileDiff when oldPath is omitted', async () => {
    await fs.writeFile(path.join(repoPath, 'old-rename.txt'), 'line1\nline2\nline3\nline4\n');
    await fs.writeFile(path.join(repoPath, 'old-rm.txt'), 'alpha\nbeta\ngamma\ndelta\n');
    await fs.writeFile(path.join(repoPath, 'old-bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    await runGit(['add', '-A'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'rename omit oldPath fixtures'], { cwd: repoPath });

    await runGit(['mv', 'old-rename.txt', 'new-rename.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'new-rename.txt'), 'line1\nline2\nline3\nline4\nline5\n');
    await runGit(['add', 'new-rename.txt'], { cwd: repoPath });

    await runGit(['mv', 'old-rm.txt', 'new-rm.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'new-rm.txt'), 'alpha\nbeta\ngamma\ndelta\nunstaged-line\n');

    await runGit(['mv', 'old-bin.dat', 'new-bin.dat'], { cwd: repoPath });

    const baseScope = scope();
    const fullStatus = await readStatus(baseScope);
    const fullDiffs = await readDiffs(baseScope, fullStatus);
    const deps = { resolveScope: async () => baseScope, readStatus: vi.fn(readStatus) };

    const stagedRename = await readReviewFileDiff('s1', {
      source: 'staged',
      path: 'new-rename.txt',
      oldPath: null,
      commitOid: null,
      branchBaseRef: null,
    }, deps);
    expect(stagedRename.diff).toEqual(fullDiffs.staged.find((item) => item.path === 'new-rename.txt'));
    expect(stagedRename.diff).toMatchObject({
      path: 'new-rename.txt',
      oldPath: 'old-rename.txt',
      status: 'renamed',
      additions: 1,
      deletions: 0,
    });

    const stagedBinaryRename = await readReviewFileDiff('s1', {
      source: 'staged',
      path: 'new-bin.dat',
      oldPath: null,
      commitOid: null,
      branchBaseRef: null,
    }, deps);
    expect(stagedBinaryRename.diff).toEqual(fullDiffs.staged.find((item) => item.path === 'new-bin.dat'));
    expect(stagedBinaryRename.diff).toMatchObject({
      path: 'new-bin.dat',
      oldPath: 'old-bin.dat',
      status: 'renamed',
      kind: 'binary',
      isBinary: true,
    });

    const unstagedAfterRename = await readReviewFileDiff('s1', {
      source: 'unstaged',
      path: 'new-rm.txt',
      oldPath: null,
      commitOid: null,
      branchBaseRef: null,
    }, deps);
    expect(unstagedAfterRename.diff).toEqual(fullDiffs.unstaged.find((item) => item.path === 'new-rm.txt'));
    expect(unstagedAfterRename.diff).toMatchObject({
      path: 'new-rm.txt',
      oldPath: 'old-rm.txt',
      additions: 1,
      deletions: 0,
    });
  });

  it('rejects over-line-limit and over-line-byte combined single-file diffs before invoking parseGitDiff', async () => {
    const manyLinesPath = 'diff --git staged-many.txt';
    const manyShortLines = 'x\n'.repeat(16_000);
    await fs.writeFile(path.join(repoPath, manyLinesPath), 'initial\n');
    await fs.writeFile(path.join(repoPath, 'deleted-many.txt'), manyShortLines);
    await fs.writeFile(path.join(repoPath, 'long-line.txt'), 'short\n');
    await runGit(['add', '-A'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'many short lines fixtures'], { cwd: repoPath });

    await fs.writeFile(path.join(repoPath, manyLinesPath), manyShortLines);
    await runGit(['add', manyLinesPath], { cwd: repoPath });
    await fs.rm(path.join(repoPath, 'deleted-many.txt'));
    await fs.writeFile(path.join(repoPath, 'long-line.txt'), `${'a'.repeat(1_100_000)}\n`);
    await runGit(['add', 'long-line.txt'], { cwd: repoPath });

    const baseScope = scope();
    const deps = { resolveScope: async () => baseScope, readStatus: vi.fn(readStatus) };

    parseGitDiffSpy.mockClear();
    const stagedDispatched: string[][] = [];
    const stagedMany = await withGitReviewDispatchCheck(
      (_cwd, args) => stagedDispatched.push([...args]),
      () => readReviewFileDiff('s1', {
        source: 'staged',
        path: manyLinesPath,
        oldPath: null,
        commitOid: null,
        branchBaseRef: null,
      }, deps),
    );
    expect(stagedMany.diff).toMatchObject({
      path: manyLinesPath,
      kind: 'too-large',
      isTooLarge: true,
    });
    expect(stagedMany.diff?.error).toContain('changed-lines');
    expect(parseGitDiffSpy).not.toHaveBeenCalled();
    expect(stagedDispatched.length).toBeLessThanOrEqual(4);

    parseGitDiffSpy.mockClear();
    const deletedDispatched: string[][] = [];
    const deletedMany = await withGitReviewDispatchCheck(
      (_cwd, args) => deletedDispatched.push([...args]),
      () => readReviewFileDiff('s1', {
        source: 'unstaged',
        path: 'deleted-many.txt',
        oldPath: null,
        commitOid: null,
        branchBaseRef: null,
      }, deps),
    );
    expect(deletedMany.diff).toMatchObject({
      path: 'deleted-many.txt',
      kind: 'too-large',
      isTooLarge: true,
    });
    expect(deletedMany.diff?.error).toContain('changed-lines');
    expect(parseGitDiffSpy).not.toHaveBeenCalled();
    expect(deletedDispatched.length).toBeLessThanOrEqual(4);

    parseGitDiffSpy.mockClear();
    const longLine = await readReviewFileDiff('s1', {
      source: 'staged',
      path: 'long-line.txt',
      oldPath: null,
      commitOid: null,
      branchBaseRef: null,
    }, deps);
    expect(longLine.diff).toMatchObject({
      path: 'long-line.txt',
      kind: 'too-large',
      isTooLarge: true,
    });
    expect(longLine.diff?.error).toContain('max-line-bytes');
    expect(parseGitDiffSpy).not.toHaveBeenCalled();
  });
});
