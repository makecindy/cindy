import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cindy-shell-open-test' },
}));

const {
  canRevealChatFile,
  isLocalOriginalForPluginOpen,
  openTaskDirectoryInEditor,
  resolveLocalCindyPackageForOpen,
  resolveLocalOriginalForPluginOpen,
  resolveShellOpenPathTarget,
} = await import('../shellOpenPath.js');

describe('openTaskDirectoryInEditor', () => {
  function setup() {
    return {
      platform: 'darwin' as NodeJS.Platform,
      requestIsCurrent: vi.fn(() => true),
      isPathAllowed: vi.fn((target: string) => !target.startsWith('/blocked')),
      realpath: vi.fn(async (target: string) => target),
      stat: vi.fn(async () => ({ isDirectory: (): boolean => true })),
      launch: vi.fn(async (_file: string, _args: string[]) => undefined),
    };
  }

  it.each([
    ['vscode', 'com.microsoft.VSCode'],
    ['cursor', 'com.todesktop.230313mzl4w4u92'],
  ])('launches only the registered %s app with the resolved directory as a single argument', async (editor, bundle) => {
    const deps = setup();
    const target = '/repo #2/.cindy-worktrees/分支 "A" & B';
    deps.realpath.mockResolvedValue(target);
    await expect(openTaskDirectoryInEditor('/alias', editor, deps)).resolves.toEqual({ success: true });
    expect(deps.launch).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-b', bundle, target]);
  });

  it.each(['', 'com.example.other', 'toString', '__proto__', null, { app: 'cursor' }])('rejects unknown editor %j', async editor => {
    const deps = setup();
    await expect(openTaskDirectoryInEditor('/repo', editor, deps)).resolves.toMatchObject({ success: false });
    expect(deps.realpath).not.toHaveBeenCalled();
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it.each(['relative', 'cindy-media://file', 'https://example.org', '/blocked/repo'])('rejects %s before reading the file system', async input => {
    const deps = setup();
    await expect(openTaskDirectoryInEditor(input, 'vscode', deps)).resolves.toMatchObject({ success: false });
    expect(deps.realpath).not.toHaveBeenCalled();
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it('rechecks the resolved path, directory type and active app session before opening', async () => {
    const deps = setup();
    const attempt = () => openTaskDirectoryInEditor('/repo', 'vscode', deps);
    deps.realpath.mockResolvedValueOnce('/blocked/target');
    await expect(attempt()).resolves.toMatchObject({ success: false });
    expect(deps.stat).not.toHaveBeenCalled();
    deps.stat.mockResolvedValueOnce({ isDirectory: () => false });
    await expect(attempt()).resolves.toMatchObject({ success: false });
    deps.stat.mockImplementationOnce(async () => {
      deps.requestIsCurrent.mockReturnValue(false);
      return { isDirectory: () => true };
    });
    await expect(attempt()).resolves.toMatchObject({ success: false });
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it('returns failure when the directory disappeared or the selected editor is unavailable', async () => {
    const deps = setup();
    deps.realpath.mockRejectedValueOnce(new Error('ENOENT'));
    await expect(openTaskDirectoryInEditor('/repo', 'vscode', deps)).resolves.toEqual({ success: false });
    expect(deps.launch).not.toHaveBeenCalled();
    deps.launch.mockRejectedValueOnce(new Error('Application not found'));
    await expect(openTaskDirectoryInEditor('/repo', 'vscode', deps)).resolves.toEqual({ success: false });
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it('never launches on unsupported platforms or after a session boundary', async () => {
    const deps = setup();
    await expect(openTaskDirectoryInEditor('/repo', 'vscode', { ...deps, platform: 'linux' })).resolves.toMatchObject({ success: false });
    deps.requestIsCurrent.mockReturnValue(false);
    await expect(openTaskDirectoryInEditor('/repo', 'vscode', deps)).resolves.toMatchObject({ success: false });
    expect(deps.realpath).not.toHaveBeenCalled();
    expect(deps.launch).not.toHaveBeenCalled();
  });
});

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

describe('canRevealChatFile', () => {
  const mac = '/Users/a/Library/Application Support/Cindy';
  const win = 'C:\\Users\\a\\AppData\\Roaming\\Cindy';
  const isolated = '/Volumes/External/profiles/isolated-dev';

  it.each([
    [mac, '/private/tmp/work/remote-file-cache/archive.zip', true],
    [mac, '/private/tmp/work/chat-attachment-cache/archive.zip', true],
    [mac, '/private/tmp/Cindy/Remote-File-Cache/chat-attachment-cache/archive.zip', true],
    [mac, `${mac}/work/remote-file-cache/archive.zip`, true],
    [mac, `${mac}/remote-file-cache-old/archive.zip`, true],
    [mac, `${mac}/remote-file-cache/a.dmg`, false],
    [mac, `${mac}/chat-attachment-cache/owner/abc.dmg`, false],
    [mac, `${mac.toUpperCase()}/Remote-File-Cache/nested/archive.zip`, false],
    [mac, `${mac}/work/../CHAT-ATTACHMENT-CACHE/owner/a.zip`, false],
    [isolated, `${isolated}/remote-file-cache/nested/archive.zip`, false],
    [isolated, `${isolated}/chat-attachment-cache/owner/a.zip`, false],
    [isolated, `${isolated}/work/chat-attachment-cache/archive.zip`, true],
  ] as const)('checks the macOS profile %s for %s', async (profile, filePath, expected) => {
    const roots = [`${profile}/remote-file-cache`, `${profile}/chat-attachment-cache`];
    await expect(canRevealChatFile(filePath, roots, {
      platform: 'darwin', isPathAllowed: () => true, realpath: async (entry) => entry,
    })).resolves.toBe(expected);
  });

  it.each([
    ['C:\\Users\\a\\work\\Remote-File-Cache\\archive.zip', true],
    ['C:\\Users\\a\\work\\chat-attachment-cache\\owner\\archive.zip', true],
    [`${win}\\remote-file-cache-old\\启动台+.dmg`, true],
    [`${win}\\Remote-File-Cache\\hash-启动台+.dmg`, false],
    ['c:/users/a/appdata/roaming/cindy/chat-attachment-cache/owner/archive.zip', false],
  ] as const)('checks Windows cache boundaries for %s', async (filePath, expected) => {
    const roots = [`${win}\\remote-file-cache`, `${win}\\chat-attachment-cache`];
    await expect(canRevealChatFile(filePath, roots, {
      platform: 'win32', isPathAllowed: () => true, realpath: async (entry) => entry,
    })).resolves.toBe(expected);
  });

  it('allows local files before the cache directories have been created', async () => {
    const file = path.resolve('project', 'remote-file-cache', 'archive.zip');
    const root = path.resolve('profile', 'remote-file-cache');
    await expect(canRevealChatFile(file, [root], {
      isPathAllowed: () => true,
      realpath: async (entry) => {
        if (entry === root) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return entry;
      },
    })).resolves.toBe(true);
  });

  it('rejects a blocked path before reading the file system', async () => {
    const realpath = vi.fn();
    await expect(canRevealChatFile(path.resolve('blocked.zip'), [], {
      isPathAllowed: () => false, realpath,
    })).resolves.toBe(false);
    expect(realpath).not.toHaveBeenCalled();
  });

  it('blocks an alias of a cache copy even when the profile itself is relocated', async () => {
    const root = `${isolated}/remote-file-cache`;
    await expect(canRevealChatFile('/work/link.zip', [root], {
      platform: 'darwin', isPathAllowed: () => true,
      realpath: async (entry) => entry === root ? '/data/cache' : '/data/cache/archive.zip',
    })).resolves.toBe(false);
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
