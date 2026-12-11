import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cindy-shell-open-test' },
}));

const {
  isLocalOriginalForPluginOpen,
  resolveLocalCindyPackageForOpen,
  resolveLocalOriginalForPluginOpen,
  resolveShellOpenPathTarget,
} = await import('../shellOpenPath.js');

describe('resolveShellOpenPathTarget', () => {
  it('keeps absolute file paths unchanged', () => {
    const target = path.resolve('/tmp', 'recording.ogg');
    expect(resolveShellOpenPathTarget(target)).toBe(target);
  });

  it('normalizes separators to the host form (forward-slash Windows paths)', () => {
    if (process.platform === 'win32') {
      expect(resolveShellOpenPathTarget('C:/Users/a/文档.docx')).toBe('C:\\Users\\a\\文档.docx');
    } else {
      expect(resolveShellOpenPathTarget('/tmp/a//b.txt')).toBe('/tmp/a/b.txt');
    }
  });

  it('strips the URI-pathname slash on a Windows drive path (injected win32)', () => {
    expect(resolveShellOpenPathTarget('/D:/Java', 'win32')).toBe('D:\\Java');
    expect(resolveShellOpenPathTarget('/d:/a/b 文档.txt', 'win32')).toBe('d:\\a\\b 文档.txt');
    expect(resolveShellOpenPathTarget('/D:', 'win32')).toBe('D:\\');
    expect(resolveShellOpenPathTarget('//server/share/x.txt', 'win32')).toBe(
      '\\\\server\\share\\x.txt',
    );
  });

  it('keeps a /D: root directory name untouched on POSIX hosts', () => {
    expect(resolveShellOpenPathTarget('/D:/Java', 'linux')).toBe('/D:/Java');
    expect(resolveShellOpenPathTarget('/D:/Java', 'darwin')).toBe('/D:/Java');
    expect(resolveShellOpenPathTarget('/D:', 'linux')).toBe('/D:');
  });

  it('resolves a valid cindy-media reference inside the main process', () => {
    const hash = 'a'.repeat(64);
    expect(resolveShellOpenPathTarget(`cindy-media://blobs/${hash}.ogg`)).toBe(
      path.resolve('/tmp/cindy-shell-open-test', 'cindy-media', 'blobs', 'aa', `${hash}.ogg`),
    );
  });

  it('rejects non-path inputs and malformed managed-media references', () => {
    expect(resolveShellOpenPathTarget('https://example.test/file.mp4')).toBeNull();
    expect(() => resolveShellOpenPathTarget('cindy-media://blobs/../../secret.ogg')).toThrow(
      'invalid url',
    );
  });
});

describe('isLocalOriginalForPluginOpen', () => {
  const roots = [
    'C:\\Users\\a\\AppData\\Roaming\\Cindy\\remote-file-cache',
    'C:\\Users\\a\\AppData\\Roaming\\Cindy\\chat-attachment-cache',
  ];
  it.each([
    ['a local original', 'C:\\work\\a.docx', 'C:\\work\\a.docx', true],
    ['a remote-file cache copy in another letter case', 'c:\\users\\a\\appdata\\roaming\\cindy\\Remote-File-Cache\\x-a.docx',
      'c:\\users\\a\\appdata\\roaming\\cindy\\Remote-File-Cache\\x-a.docx', false],
    ['a chat attachment cache copy', 'C:\\Users\\a\\AppData\\Roaming\\Cindy\\chat-attachment-cache\\o\\a.bin',
      'C:\\Users\\a\\AppData\\Roaming\\Cindy\\chat-attachment-cache\\o\\a.bin', false],
    ['a managed media reference', 'cindy-media://blobs/abc.docx', 'C:\\data\\blobs\\abc.docx', false],
    ['a sibling folder sharing only a prefix', 'C:\\Users\\a\\AppData\\Roaming\\Cindy\\remote-file-cache-old\\a.docx',
      'C:\\Users\\a\\AppData\\Roaming\\Cindy\\remote-file-cache-old\\a.docx', true],
  ])('%s', (_label, input, resolved, expected) => {
    expect(isLocalOriginalForPluginOpen(input, resolved, roots, 'win32')).toBe(expected);
  });
});

it('rejects a file whose resolved target is inside a relocated cache root', async () => {
  const file = path.resolve('workspace', 'document.docx');
  const cache = path.resolve('data', 'remote-cache');
  const cacheTarget = path.resolve('relocated-cache');
  const target = path.join(cacheTarget, 'document.docx');
  const stat = vi.fn(async () => ({ isFile: () => true }));
  await expect(resolveLocalOriginalForPluginOpen(file, file, [cache], () => true, {
    realpath: async (entry) => entry === file ? target : cacheTarget,
    stat,
  })).resolves.toBeNull();
  expect(stat).not.toHaveBeenCalled();
});

describe('resolveLocalCindyPackageForOpen', () => {
  it('resolves allowed .cindy files, falls through on directories/dotfiles/hash filenames, and blocks escaping symlinks', async () => {
    const pkg = path.resolve('workspace', 'eval-lab-1.0.0.cindy');
    const linked = path.resolve('workspace', 'real-eval-lab.cindy');
    const linkedZip = path.resolve('workspace', 'real-eval-lab.zip');
    const escaped = path.resolve('forbidden', 'secret.cindy');

    await expect(
      resolveLocalCindyPackageForOpen(pkg, () => true, {
        realpath: async () => linked,
        stat: async () => ({ isFile: () => true }),
      }),
    ).resolves.toEqual({ kind: 'package', targetPath: linked });

    await expect(
      resolveLocalCindyPackageForOpen(pkg, () => true, {
        realpath: async () => linkedZip,
        stat: async () => ({ isFile: () => true }),
      }),
    ).resolves.toEqual({ kind: 'package', targetPath: pkg });

    await expect(
      resolveLocalCindyPackageForOpen(pkg, (entry) => entry !== escaped, {
        realpath: async () => escaped,
        stat: async () => ({ isFile: () => true }),
      }),
    ).resolves.toEqual({ kind: 'blocked' });

    await expect(
      resolveLocalCindyPackageForOpen(pkg, () => true, {
        realpath: async () => linked,
        stat: async () => ({ isFile: () => false }),
      }),
    ).resolves.toEqual({ kind: 'not-package' });

    const realpath = vi.fn();
    for (const nonPackage of [
      path.resolve('workspace', '.cindy'),
      path.resolve('cache', '0123456789abcdef0123-v2-0123456789abcdef0123-.cindy'),
      path.resolve('workspace', 'eval-lab.cindy#bak'),
    ]) {
      await expect(
        resolveLocalCindyPackageForOpen(nonPackage, () => true, {
          realpath,
          stat: async () => ({ isFile: () => true }),
        }),
      ).resolves.toEqual({ kind: 'not-package' });
    }
    expect(realpath).not.toHaveBeenCalled();
  });
});
