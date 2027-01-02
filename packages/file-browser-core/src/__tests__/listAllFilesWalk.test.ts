import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listAllFiles, listAllFilesWalk } from '../listAllFiles.js';
import { __clearCacheForTesting, loadIgnoreMatcher } from '../ignore.js';

function resolveRealRg(): string | null {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const bundled = path.resolve(
    import.meta.dirname,
    '../../../../apps/ripgrep-bin',
    `${process.platform}-${process.arch}`,
    exe,
  );
  for (const candidate of ['rg', bundled]) {
    if (spawnSync(candidate, ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0) return candidate;
  }
  return null;
}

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

  it('stops reading directory entries early via opendir once cap is exceeded', async () => {
    const bigDir = path.join(workdir, 'many');
    await mkdir(bigDir);
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => writeFile(path.join(bigDir, `item_${i}.ts`), 'x\n', 'utf8')),
    );

    const originalOpendir = fsPromises.opendir.bind(fsPromises);
    let readCalls = 0;
    let closedCount = 0;
    const spy = vi.spyOn(fsPromises, 'opendir').mockImplementation(async (...args) => {
      const handle = await originalOpendir(...args);
      const originalRead = handle.read.bind(handle);
      const originalClose = handle.close.bind(handle);
      handle.read = (async () => {
        readCalls += 1;
        return originalRead();
      }) as typeof handle.read;
      handle.close = (async () => {
        closedCount += 1;
        return originalClose();
      }) as typeof handle.close;
      return handle;
    });
    try {
      const res = await listAllFilesWalk({ workdir: bigDir, cap: 5 });
      expect(res.truncated).toBe(true);
      expect(res.files).toHaveLength(5);
      expect(readCalls).toBe(6);
      expect(closedCount).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('filename listing with Git metadata', () => {
  const rgPath = resolveRealRg();

  for (const backend of ['walk', 'rg']) {
    it.skipIf(backend === 'rg' && !rgPath)(`excludes Git directories before applying the cap using ${backend}`, async () => {
      const workdir = await mkdtemp(path.join(os.tmpdir(), 'git-file-list-'));
      try {
        const visible = ['.env', '.github/workflow.yml', '.gitignore', 'src/main.ts'];
        for (const file of [...visible, '.git/config', 'src/.git/objects/ab/cd']) {
          const destination = path.join(workdir, file);
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, '');
        }
        const list = (cap: number) => backend === 'rg'
          ? listAllFiles({ workdir, rgPath: rgPath!, cap })
          : listAllFilesWalk({ workdir, cap });
        const result = await list(visible.length);
        expect(result.truncated).toBe(false);
        expect(result.files.sort()).toEqual(visible);
        expect((await list(visible.length - 1)).truncated).toBe(true);
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    });
  }
});
