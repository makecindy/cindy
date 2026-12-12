import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listAllFilesWalk } from '../listAllFiles.js';
import { __clearCacheForTesting, loadIgnoreMatcher } from '../ignore.js';

describe('listAllFilesWalk', () => {
  let workdir: string;

  beforeEach(async () => {
    __clearCacheForTesting();
    workdir = await mkdtemp(path.join(os.tmpdir(), 'walk-test-'));
    await writeFile(path.join(workdir, '.gitignore'), 'ignored-dir/\n*.log\n', 'utf8');
    await mkdir(path.join(workdir, 'src', 'deep'), { recursive: true });
    await mkdir(path.join(workdir, 'ignored-dir'));
    await mkdir(path.join(workdir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(workdir, 'README.md'), '# hi\n', 'utf8');
    await writeFile(path.join(workdir, '.hidden.txt'), 'dot\n', 'utf8');
    await writeFile(path.join(workdir, 'src', 'a.ts'), 'a\n', 'utf8');
    await writeFile(path.join(workdir, 'src', 'deep', 'b.ts'), 'b\n', 'utf8');
    await writeFile(path.join(workdir, 'src', 'noise.log'), 'log\n', 'utf8');
    await writeFile(path.join(workdir, 'ignored-dir', 'x.txt'), 'x\n', 'utf8');
    await writeFile(path.join(workdir, 'node_modules', 'pkg', 'index.js'), 'm\n', 'utf8');
  });

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  it('honors gitignore + builtin ignore, includes dotfiles, recurses', async () => {
    const res = await listAllFilesWalk({ workdir });
    expect(res.truncated).toBe(false);
    expect(res.files).toEqual(
      expect.arrayContaining(['README.md', '.hidden.txt', 'src/a.ts', 'src/deep/b.ts']),
    );
    expect(res.files.some((f) => f.startsWith('ignored-dir/'))).toBe(false);
    expect(res.files).not.toContain('src/noise.log');
    expect(res.files.some((f) => f.startsWith('node_modules/'))).toBe(false);
  });

  it('caps and marks truncated', async () => {
    const res = await listAllFilesWalk({ workdir, cap: 2 });
    expect(res.truncated).toBe(true);
    expect(res.files.length).toBe(2);
  });

  it('only truncates after finding a file beyond the cap', async () => {
    const exact = path.join(workdir, 'exact');
    await mkdir(exact);
    await writeFile(path.join(exact, 'a.ts'), 'a\n', 'utf8');
    await writeFile(path.join(exact, 'b.ts'), 'b\n', 'utf8');

    const atCap = await listAllFilesWalk({ workdir: exact, cap: 2 });
    expect(atCap.files).toHaveLength(2);
    expect(atCap.truncated).toBe(false);

    const overCap = await listAllFilesWalk({ workdir: exact, cap: 1 });
    expect(overCap.files).toHaveLength(1);
    expect(overCap.truncated).toBe(true);
  });

  it('skips symlinks (no follow, no loops)', async () => {
    await symlink(workdir, path.join(workdir, 'src', 'loop'), 'junction');
    const res = await listAllFilesWalk({ workdir });
    expect(res.truncated).toBe(false);
    expect(res.files.some((f) => f.includes('loop'))).toBe(false);
  });

  it('不跟随「显示被忽略的目录」:树放行 build/,筛选清单仍然不含它', async () => {
    await mkdir(path.join(workdir, 'build'));
    await writeFile(path.join(workdir, 'build', 'bundle.js'), 'x\n', 'utf8');

    const treeMatcher = await loadIgnoreMatcher(workdir, {
      honorVcsIgnore: false,
      showIgnoredDirs: true,
    });
    expect(treeMatcher.ignores('build/', true)).toBe(false);

    const res = await listAllFilesWalk({ workdir });
    expect(res.files.some((f) => f.startsWith('build/'))).toBe(false);
  });
});
