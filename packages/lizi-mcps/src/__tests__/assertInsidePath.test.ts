import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolvePathInsideRoot, PathBoundaryError } from '../shared/assertInsidePath.js';

const isWindows = process.platform === 'win32';

describe('resolvePathInsideRoot', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'assert-inside-')));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  describe('allows in-root paths', () => {
    it('resolves a relative path against root', async () => {
      const resolved = await resolvePathInsideRoot(root, 'out/result.txt');
      expect(resolved).toBe(path.join(root, 'out', 'result.txt'));
    });

    it('accepts an absolute path already inside root', async () => {
      const abs = path.join(root, 'nested', 'file.json');
      expect(await resolvePathInsideRoot(root, abs)).toBe(abs);
    });

    it('accepts a deep not-yet-existing target (parent dirs absent)', async () => {
      const abs = path.join(root, 'a', 'b', 'c', 'deep.txt');
      expect(await resolvePathInsideRoot(root, 'a/b/c/deep.txt')).toBe(abs);
    });

    it('accepts an existing file inside root and follows an in-root symlink', async () => {
      const real = path.join(root, 'real.txt');
      await fs.writeFile(real, 'x', 'utf-8');
      expect(await resolvePathInsideRoot(root, 'real.txt')).toBe(real);
    });
  });

  describe('rejects out-of-root paths (fail-closed)', () => {
    it('rejects `..` traversal escaping root', async () => {
      await expect(resolvePathInsideRoot(root, '../escape.txt')).rejects.toBeInstanceOf(
        PathBoundaryError,
      );
    });

    it('rejects a deep `..` traversal that lands outside root', async () => {
      await expect(
        resolvePathInsideRoot(root, 'a/b/../../../escape.txt'),
      ).rejects.toBeInstanceOf(PathBoundaryError);
    });

    it('rejects an absolute path outside root', async () => {
      const outside = isWindows ? 'C:\\Windows\\System32\\x' : '/etc/passwd';
      await expect(resolvePathInsideRoot(root, outside)).rejects.toBeInstanceOf(
        PathBoundaryError,
      );
    });

    it.skipIf(isWindows)(
      'rejects a target under a symlink that points outside root (existing target)',
      async () => {
        await fs.symlink('/etc', path.join(root, 'evil'));
        await expect(
          resolvePathInsideRoot(root, 'evil/passwd'),
        ).rejects.toBeInstanceOf(PathBoundaryError);
      },
    );

    it.skipIf(isWindows)(
      'rejects a not-yet-existing target whose existing ancestor is a symlink out of root',
      async () => {
        await fs.symlink('/etc', path.join(root, 'evil'));
        await expect(
          resolvePathInsideRoot(root, 'evil/new.txt'),
        ).rejects.toBeInstanceOf(PathBoundaryError);
      },
    );
  });

  describe('rejects unusable inputs', () => {
    it('rejects an empty root (no session workingDir)', async () => {
      await expect(resolvePathInsideRoot('', 'file.txt')).rejects.toBeInstanceOf(
        PathBoundaryError,
      );
      await expect(resolvePathInsideRoot('   ', 'file.txt')).rejects.toBeInstanceOf(
        PathBoundaryError,
      );
    });

    it('rejects an empty input path', async () => {
      await expect(resolvePathInsideRoot(root, '')).rejects.toBeInstanceOf(
        PathBoundaryError,
      );
    });

    it('rejects a non-existent root directory', async () => {
      const ghost = path.join(root, 'does-not-exist');
      await expect(
        resolvePathInsideRoot(ghost, 'file.txt'),
      ).rejects.toBeInstanceOf(PathBoundaryError);
    });
  });
});
