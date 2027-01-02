import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseRemoteDesktopRequest, type DesktopFileAction } from '@cindy/device-link';

type FsHooks = {
  link?: typeof FsPromises.link;
  copyFile?: typeof FsPromises.copyFile;
  rename?: typeof FsPromises.rename;
  unlink?: typeof FsPromises.unlink;
  lstat?: typeof FsPromises.lstat;
  open?: typeof FsPromises.open;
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
    lstat: ((...args: Parameters<typeof FsPromises.lstat>) =>
      (hooks.current.lstat ?? actual.lstat)(...args)) as typeof FsPromises.lstat,
    open: (...args: Parameters<typeof FsPromises.open>) =>
      (hooks.current.open ?? actual.open)(...args),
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
  sourceRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-drop-src-')));
  targetRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-drop-dst-')));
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

  it('never overwrites a file created concurrently between hard-link fallback and destination creation', async () => {
    const sink = await DesktopFileSink.create([{ path: 'race.txt', size: 7 }], check, targetRoot, false);
    await sink.write(0, Buffer.from('dropped').toString('base64'), check);
    const racedPath = path.join(targetRoot, 'race.txt');
    let injected = false;

    hooks.current.link = async (_src, dest) => {
      if (!injected && String(dest) === racedPath) {
        injected = true;
        await writeFile(racedPath, 'from-other-app');
      }
      throw errno('ENOTSUP', 'ENOTSUP: hard link unsupported');
    };
    hooks.current.lstat = (async (targetPath, options) => {
      if (String(targetPath) === racedPath && injected) {
        throw errno('ENOENT', 'ENOENT: simulated race before concurrent creation');
      }
      return hooks.actual!.lstat(targetPath, options as never);
    }) as typeof FsPromises.lstat;

    await sink.publishDrop(check);

    expect(injected).toBe(true);
    expect(await readFile(racedPath, 'utf8')).toBe('from-other-app');
    expect(await readFile(path.join(targetRoot, 'race (2).txt'), 'utf8')).toBe('dropped');
    expect((await readdir(targetRoot)).filter(name => name.startsWith('.cindy-transfer-'))).toEqual([]);
  });

  it('preserves an existing same-name file when fallback fails with EMFILE before creating the destination', async () => {
    const existingPath = path.join(targetRoot, 'existing.txt');
    await writeFile(existingPath, 'do-not-delete');

    const sink = await DesktopFileSink.create([{ path: 'existing.txt', size: 7 }], check, targetRoot, false);
    await sink.write(0, Buffer.from('dropped').toString('base64'), check);

    let emfileThrown = false;
    hooks.current.link = async () => {
      throw errno('EXDEV', 'EXDEV: cross-device link');
    };
    hooks.current.copyFile = async () => {
      emfileThrown = true;
      throw errno('EMFILE', 'EMFILE: too many open files');
    };
    hooks.current.open = async (filePath, flags, mode) => {
      if (String(filePath) === existingPath) {
        emfileThrown = true;
        throw errno('EMFILE', 'EMFILE: too many open files');
      }
      return hooks.actual!.open(filePath, flags, mode);
    };

    await expect(sink.publishDrop(check)).rejects.toThrow('EMFILE');

    expect(emfileThrown).toBe(true);
    expect(await readFile(existingPath, 'utf8')).toBe('do-not-delete');
    expect((await readdir(targetRoot)).sort()).toEqual(['existing.txt']);
  });

  it('cleans up an exclusively created destination if opening the staged source fails with EMFILE', async () => {
    await writeFile(path.join(targetRoot, 'keep.txt'), 'stay');
    const sink = await DesktopFileSink.create([{ path: 'fresh.txt', size: 5 }], check, targetRoot, false);
    await sink.write(0, Buffer.from('hello').toString('base64'), check);

    hooks.current.link = async () => {
      throw errno('EXDEV', 'EXDEV: cross-device link');
    };
    hooks.current.open = async (filePath, flags, mode) => {
      if (String(filePath).includes('.cindy-transfer-') && String(filePath).endsWith('fresh.txt')) {
        throw errno('EMFILE', 'EMFILE: too many open files opening source');
      }
      return hooks.actual!.open(filePath, flags, mode);
    };

    await expect(sink.publishDrop(check)).rejects.toThrow('EMFILE');

    expect((await readdir(targetRoot)).sort()).toEqual(['keep.txt']);
    expect(await readFile(path.join(targetRoot, 'keep.txt'), 'utf8')).toBe('stay');
  });

  it.each(['ENOTSUP', 'EXDEV'] as const)(
    'unlinks each staged file right after copying on %s so only one extra file of free space is needed',
    async code => {
      const fileSize = 2048;
      const files = await Promise.all(['one.bin', 'two.bin', 'three.bin'].map(async (name, i) => {
        const file = path.join(sourceRoot, name);
        await writeFile(file, Buffer.alloc(fileSize, i + 1));
        return file;
      }));

      let remainingBytes = fileSize;
      let trackingSpace = false;

      hooks.current.link = async () => {
        trackingSpace = true;
        throw errno(code, `${code}: hard link unsupported`);
      };
      hooks.current.copyFile = async (src, dest, mode) => {
        const size = (await stat(src)).size;
        if (size > remainingBytes) throw errno('ENOSPC', 'ENOSPC: no space left on device');
        remainingBytes -= size;
        return hooks.actual!.copyFile(src, dest, mode);
      };
      hooks.current.open = async (filePath, flags, mode) => {
        const handle = await hooks.actual!.open(filePath, flags, mode);
        if (!trackingSpace || !String(filePath).startsWith(targetRoot) || String(filePath).includes('.cindy-transfer-')) {
          return handle;
        }
        const origWrite = handle.write.bind(handle);
        handle.write = (async (buffer: Uint8Array, offset?: number, length?: number, position?: number | null) => {
          const toWrite = length ?? buffer.byteLength;
          if (toWrite > remainingBytes) throw errno('ENOSPC', 'ENOSPC: no space left on device');
          const res = await origWrite(buffer, offset, length, position);
          remainingBytes -= res.bytesWritten;
          return res;
        }) as typeof handle.write;
        return handle;
      };
      hooks.current.unlink = async targetPath => {
        const size = await stat(targetPath).then(s => s.size).catch(() => 0);
        await hooks.actual!.unlink(targetPath);
        if (trackingSpace) remainingBytes += size;
      };

      const { options } = createDropFixture(targetRoot);
      expect(await transferViewerFiles({ paths: files, point }, options)).toBe(true);

      expect(await readFile(path.join(targetRoot, 'one.bin'))).toEqual(Buffer.alloc(fileSize, 1));
      expect(await readFile(path.join(targetRoot, 'two.bin'))).toEqual(Buffer.alloc(fileSize, 2));
      expect(await readFile(path.join(targetRoot, 'three.bin'))).toEqual(Buffer.alloc(fileSize, 3));
      expect((await readdir(targetRoot)).filter(name => name.startsWith('.cindy-transfer-'))).toEqual([]);
    },
  );

  it.each(['link', 'enotsup-copy', 'exdev-copy'] as const)(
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
      } else {
        const linkCode = mode === 'enotsup-copy' ? 'ENOTSUP' : 'EXDEV';
        hooks.current.link = async () => {
          throw errno(linkCode, `${linkCode}: unsupported`);
        };
        hooks.current.open = async (filePath, flags, modeArg) => {
          const handle = await hooks.actual!.open(filePath, flags, modeArg);
          if (!String(filePath).endsWith('fail.txt') || String(filePath).includes('.cindy-transfer-')) {
            return handle;
          }
          const origWrite = handle.write.bind(handle);
          handle.write = (async () => {
            await origWrite(Buffer.from('pa'), 0, 2, 0);
            throw errno('ENOSPC', 'ENOSPC: partial copy failed');
          }) as typeof handle.write;
          return handle;
        };
      }

      await expect(sink.publishDrop(check)).rejects.toThrow(/EIO|ENOSPC/);

      expect((await readdir(targetRoot)).sort()).toEqual(['existing-dir', 'existing.txt', 'two.txt']);
      expect(await readFile(path.join(targetRoot, 'existing.txt'), 'utf8')).toBe('keep-existing');
      expect(await readFile(path.join(targetRoot, 'two.txt'), 'utf8')).toBe('existing-two');
      expect(await readFile(path.join(targetRoot, 'existing-dir', 'stay.txt'), 'utf8')).toBe('stay-here');
    },
  );

  it.each(['enotsup-copy', 'link'] as const)(
    'does not unlink a destination replaced by another app when a later entry triggers rollback (%s)',
    async mode => {
      const sink = await DesktopFileSink.create(
        [
          { path: 'first.txt', size: 5 },
          { path: 'second.txt', size: 6 },
        ],
        check,
        targetRoot,
        false,
      );
      await sink.write(0, Buffer.from('first').toString('base64'), check);
      await sink.write(5, Buffer.from('second').toString('base64'), check);

      const firstPath = path.join(targetRoot, 'first.txt');
      const secondPath = path.join(targetRoot, 'second.txt');
      const replacementPath = path.join(targetRoot, 'replacement.tmp');
      let replaced = false;

      const replaceWithOtherAppFile = async () => {
        if (replaced) return;
        replaced = true;
        await writeFile(replacementPath, 'replaced-by-other-app');
        await hooks.actual!.rename(replacementPath, firstPath);
      };

      if (mode === 'enotsup-copy') {
        hooks.current.link = async (_src, dest) => {
          if (String(dest) === secondPath) throw errno('EIO', 'EIO: later entry failed');
          throw errno('ENOTSUP', 'ENOTSUP: hard link unsupported');
        };
        hooks.current.open = async (filePath, flags, modeArg) => {
          const handle = await hooks.actual!.open(filePath, flags, modeArg);
          if (String(filePath) !== firstPath) return handle;
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            await origClose();
            await replaceWithOtherAppFile();
          };
          return handle;
        };
      } else {
        hooks.current.link = async (src, dest) => {
          if (String(dest) === secondPath) throw errno('EIO', 'EIO: later entry failed');
          await hooks.actual!.link(src, dest);
          if (String(dest) === firstPath) await replaceWithOtherAppFile();
        };
      }

      await expect(sink.publishDrop(check)).rejects.toThrow('EIO');

      expect(replaced).toBe(true);
      expect(await readFile(firstPath, 'utf8')).toBe('replaced-by-other-app');
      expect((await readdir(targetRoot)).sort()).toEqual(['first.txt']);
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
