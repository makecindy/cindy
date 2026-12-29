import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseRemoteDesktopRequest, type DesktopFileAction } from '@cindy/device-link';

type FsHooks = {
  link?: typeof FsPromises.link;
  copyFile?: typeof FsPromises.copyFile;
  rename?: typeof FsPromises.rename;
  unlink?: typeof FsPromises.unlink;
};

const hooks = vi.hoisted((): { actual?: typeof FsPromises; current: FsHooks } => ({
  current: {},
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>();
  hooks.actual = actual;
  return {
    ...actual,
    link: (...args: Parameters<typeof FsPromises.link>) =>
      (hooks.current.link ?? actual.link)(...args),
    copyFile: (...args: Parameters<typeof FsPromises.copyFile>) =>
      (hooks.current.copyFile ?? actual.copyFile)(...args),
    rename: (...args: Parameters<typeof FsPromises.rename>) =>
      (hooks.current.rename ?? actual.rename)(...args),
    unlink: (...args: Parameters<typeof FsPromises.unlink>) =>
      (hooks.current.unlink ?? actual.unlink)(...args),
  };
});

vi.mock('../fileClipboardCore', async importOriginal => ({
  ...await importOriginal<typeof import('../fileClipboardCore')>(),
  fileClipboardSupported: true,
}));

import { DesktopFileSink } from '../desktopFilesCore';
import { DesktopFileHost, transferViewerFiles } from '../desktopFilesTransportCore';
import type { FileClipboardPort } from '../fileClipboardCore';

const check = () => {};
const point = { x: 0.4, y: 0.6 };

let sourceRoot: string;
let targetRoot: string;

function errno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function createDropFixture(dropFolder: string) {
  const board: FileClipboardPort = async (_args, verify) => {
    verify();
    return { version: '1', paths: [] };
  };
  const host = new DesktopFileHost(board, async () => dropFolder);
  const request = async (message: DesktopFileAction) => {
    const parsed = parseRemoteDesktopRequest({ op: 'desktopFiles', lease: 'lease', ...message });
    if (parsed.op !== 'desktopFiles') throw new Error('invalid');
    return host.handle(parsed, () => true, async () => true, 'peer', '', () => false);
  };
  return {
    options: { check, request, board, progress: vi.fn(), stream: true },
    host,
  };
}

beforeEach(async () => {
  hooks.current = {};
  sourceRoot = await mkdtemp(path.join(tmpdir(), 'cindy-drop-src-'));
  targetRoot = await mkdtemp(path.join(tmpdir(), 'cindy-drop-dst-'));
});

afterEach(async () => {
  hooks.current = {};
  await rm(sourceRoot, { recursive: true, force: true });
  await rm(targetRoot, { recursive: true, force: true });
});

describe('DesktopFileSink publishDrop hard-link fallback and cleanup', () => {
  it.each(['EISDIR', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'] as const)(
    'falls back cleanly when hard link fails with %s and preserves existing colliding files',
    async code => {
      const srcDir = path.join(sourceRoot, 'folder');
      await mkdir(path.join(srcDir, 'empty'), { recursive: true });
      await writeFile(path.join(srcDir, 'nested.txt'), 'nested-data');
      const srcFile = path.join(sourceRoot, 'two.txt');
      await writeFile(srcFile, 'dropped-two');
      await writeFile(path.join(targetRoot, 'two.txt'), 'existing-two');

      hooks.current.link = async () => {
        throw errno(code, `${code}: hard link unsupported`);
      };

      const { options } = createDropFixture(targetRoot);
      expect(await transferViewerFiles({ paths: [srcDir, srcFile], point }, options)).toBe(true);

      expect(await readFile(path.join(targetRoot, 'two.txt'), 'utf8')).toBe('existing-two');
      expect(await readFile(path.join(targetRoot, 'two (2).txt'), 'utf8')).toBe('dropped-two');
      expect(await readFile(path.join(targetRoot, 'folder', 'nested.txt'), 'utf8')).toBe('nested-data');
      expect(await readdir(path.join(targetRoot, 'folder', 'empty'))).toEqual([]);
      expect((await readdir(targetRoot)).filter(name => name.startsWith('.cindy-transfer-'))).toEqual([]);
    },
  );

  it('publishes without requiring double free space when hard link fails with ENOTSUP', async () => {
    const payloadA = Buffer.alloc(4096, 0x61);
    const payloadB = Buffer.alloc(2048, 0x62);
    const fileA = path.join(sourceRoot, 'a.bin');
    const fileB = path.join(sourceRoot, 'b.bin');
    await writeFile(fileA, payloadA);
    await writeFile(fileB, payloadB);

    let remainingBytes = 0;

    hooks.current.link = async () => {
      throw errno('ENOTSUP', 'ENOTSUP: operation not supported on exFAT');
    };
    hooks.current.copyFile = async (src, dest, mode) => {
      const size = (await stat(src)).size;
      if (size > remainingBytes) throw errno('ENOSPC', 'ENOSPC: no space left on device');
      remainingBytes -= size;
      return hooks.actual!.copyFile(src, dest, mode);
    };
    hooks.current.unlink = async targetPath => {
      const size = await stat(targetPath).then(s => s.size).catch(() => 0);
      await hooks.actual!.unlink(targetPath);
      remainingBytes += size;
    };

    const { options } = createDropFixture(targetRoot);
    expect(await transferViewerFiles({ paths: [fileA, fileB], point }, options)).toBe(true);

    expect(await readFile(path.join(targetRoot, 'a.bin'))).toEqual(payloadA);
    expect(await readFile(path.join(targetRoot, 'b.bin'))).toEqual(payloadB);
    expect((await readdir(targetRoot)).filter(name => name.startsWith('.cindy-transfer-'))).toEqual([]);
  });

  it('deletes each staged file immediately after copyFile on EXDEV so only one extra file of free space is needed', async () => {
    const fileSize = 2048;
    const files = await Promise.all(['one.bin', 'two.bin', 'three.bin'].map(async (name, i) => {
      const file = path.join(sourceRoot, name);
      await writeFile(file, Buffer.alloc(fileSize, i + 1));
      return file;
    }));

    let remainingBytes = fileSize;

    hooks.current.link = async () => {
      throw errno('EXDEV', 'EXDEV: cross-device link not permitted');
    };
    hooks.current.rename = async () => {
      throw errno('EXDEV', 'EXDEV: cross-device rename not permitted');
    };
    hooks.current.copyFile = async (src, dest, mode) => {
      const size = (await stat(src)).size;
      if (size > remainingBytes) throw errno('ENOSPC', 'ENOSPC: no space left on device');
      remainingBytes -= size;
      return hooks.actual!.copyFile(src, dest, mode);
    };
    hooks.current.unlink = async targetPath => {
      const size = await stat(targetPath).then(s => s.size).catch(() => 0);
      await hooks.actual!.unlink(targetPath);
      remainingBytes += size;
    };

    const { options } = createDropFixture(targetRoot);
    expect(await transferViewerFiles({ paths: files, point }, options)).toBe(true);

    expect(await readFile(path.join(targetRoot, 'one.bin'))).toEqual(Buffer.alloc(fileSize, 1));
    expect(await readFile(path.join(targetRoot, 'two.bin'))).toEqual(Buffer.alloc(fileSize, 2));
    expect(await readFile(path.join(targetRoot, 'three.bin'))).toEqual(Buffer.alloc(fileSize, 3));
    expect((await readdir(targetRoot)).filter(name => name.startsWith('.cindy-transfer-'))).toEqual([]);
  });

  it.each(['link', 'enotsup-rename', 'exdev-copy'] as const)(
    'cleans up only newly published files and folders when publishDrop fails midway (%s)',
    async mode => {
      await writeFile(path.join(targetRoot, 'existing.txt'), 'keep-existing');
      await writeFile(path.join(targetRoot, 'two.txt'), 'existing-two');
      await mkdir(path.join(targetRoot, 'existing-dir'));
      await writeFile(path.join(targetRoot, 'existing-dir', 'stay.txt'), 'stay-here');

      const sink = await DesktopFileSink.create(
        [
          { path: 'new-dir', size: null },
          { path: 'new-dir/empty-sub', size: null },
          { path: 'new-dir/first.txt', size: 5 },
          { path: 'two.txt', size: 6 },
          { path: 'new-dir/fail.txt', size: 4 },
        ],
        check,
        targetRoot,
        false,
      );
      await sink.write(0, Buffer.from('first').toString('base64'), check);
      await sink.write(5, Buffer.from('second').toString('base64'), check);
      await sink.write(11, Buffer.from('boom').toString('base64'), check);

      if (mode === 'link') {
        hooks.current.link = async (src, dest) => {
          if (String(dest).endsWith('fail.txt')) throw errno('EIO', 'EIO: simulated failure');
          return hooks.actual!.link(src, dest);
        };
      } else if (mode === 'enotsup-rename') {
        hooks.current.link = async () => {
          throw errno('ENOTSUP', 'ENOTSUP: unsupported');
        };
        hooks.current.rename = async (src, dest) => {
          if (String(dest).endsWith('fail.txt')) throw errno('EIO', 'EIO: simulated rename failure');
          return hooks.actual!.rename(src, dest);
        };
      } else {
        hooks.current.link = async () => {
          throw errno('EXDEV', 'EXDEV: cross-device');
        };
        hooks.current.copyFile = async (src, dest, flags) => {
          if (String(dest).endsWith('fail.txt')) {
            await writeFile(dest, 'pa');
            throw errno('ENOSPC', 'ENOSPC: partial copy failed');
          }
          return hooks.actual!.copyFile(src, dest, flags);
        };
      }

      await expect(sink.publishDrop(check)).rejects.toThrow(/EIO|ENOSPC/);

      expect((await readdir(targetRoot)).sort()).toEqual(['existing-dir', 'existing.txt', 'two.txt']);
      expect(await readFile(path.join(targetRoot, 'existing.txt'), 'utf8')).toBe('keep-existing');
      expect(await readFile(path.join(targetRoot, 'two.txt'), 'utf8')).toBe('existing-two');
      expect(await readFile(path.join(targetRoot, 'existing-dir', 'stay.txt'), 'utf8')).toBe('stay-here');
    },
  );

  it('publishes normally on local disk without errors', async () => {
    const file = path.join(sourceRoot, 'normal.txt');
    await writeFile(file, 'local-ok');
    const { options } = createDropFixture(targetRoot);
    expect(await transferViewerFiles({ paths: [file], point }, options)).toBe(true);
    expect(await readFile(path.join(targetRoot, 'normal.txt'), 'utf8')).toBe('local-ok');
    expect((await readdir(targetRoot)).filter(name => name.startsWith('.cindy-transfer-'))).toEqual([]);
  });
});
