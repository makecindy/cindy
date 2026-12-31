import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn }) }));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cindy-shell-open-test' },
}));

const {
  isLocalOriginalFile,
  openCodeOriginal,
  openTaskDirectoryInEditor,
  resolveChatFileForReveal,
  resolveLocalCindyPackageForOpen,
  resolveLocalOriginalForPluginOpen,
  resolveShellOpenPathTarget,
} = await import('../shellOpenPath.js');

it('opens only an allowed non-executable local code original in the current session', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-preview-'));
  try {
    warn.mockClear();
    const file = path.join(dir, 'query 1.SQL');
    const cache = path.join(dir, 'cache');
    await fs.writeFile(file, 'SELECT 1');
    const openPath = vi.fn(async (_target: string) => '');
    const deps = { managedCopyRoots: [cache], isPathAllowed: () => true, requestIsCurrent: () => true, openPath };
    const target = await fs.realpath(file);
    expect(await openCodeOriginal(file, deps)).toEqual({ success: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(target);
    if (process.platform === 'win32') {
      const msys = (value: string) => '/' + value[0].toLowerCase() + value.slice(2).replaceAll('\\', '/');
      openPath.mockClear();
      expect(await openCodeOriginal(msys(file), deps)).toEqual({ success: true });
      expect(openPath).toHaveBeenCalledExactlyOnceWith(target);
      expect(await openCodeOriginal(msys(file), { ...deps, managedCopyRoots: [dir] })).toEqual({ success: false });
      expect(openPath).toHaveBeenCalledTimes(1);
    }
    expect(warn).not.toHaveBeenCalled();
    openPath.mockClear();
    await fs.mkdir(cache);
    const copy = path.join(cache, 'copy.sql');
    await fs.copyFile(file, copy);
    for (const input of [copy, 'relative.sql', 'cindy-media://copy.sql', '//server/share/query.sql']) {
      expect(await openCodeOriginal(input, deps)).toEqual({ success: false });
    }
    expect(await openCodeOriginal(file, { ...deps, isPathAllowed: () => false })).toEqual({ success: false });
    const requestIsCurrent = vi.fn(() => false).mockReturnValueOnce(true);
    expect(await openCodeOriginal(file, { ...deps, requestIsCurrent })).toEqual({ success: false });
    if (process.platform !== 'win32') {
      const script = path.join(dir, 'script.sh');
      const alias = path.join(dir, 'alias.sql');
      await fs.writeFile(script, '');
      await fs.symlink(script, alias);
      expect(await openCodeOriginal(alias, deps)).toEqual({ success: false });
      await fs.chmod(file, 0o755);
      expect(await openCodeOriginal(file, deps)).toEqual({ success: false });
    }
    expect(openPath).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('opens only the exact file read by the preview and rechecks its physical location', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-preview-'));
  try {
    const parent = path.join(dir, 'other');
    const nested = path.join(parent, 'nested');
    await fs.mkdir(nested, { recursive: true });
    const file = path.join(parent, 'query%201.sql');
    await fs.writeFile(file, '');
    await fs.writeFile(path.join(parent, 'query 1.sql'), '');
    let input = file;
    if (process.platform !== 'win32') {
      const link = path.join(dir, 'link');
      await fs.symlink(nested, link);
      input = link + '/../query%201.sql';
      await fs.writeFile(path.join(dir, 'query%201.sql'), '');
    }
    const target = await fs.realpath(file);
    const openPath = vi.fn(async (_target: string) => '');
    const deps = { managedCopyRoots: [], isPathAllowed: () => true, requestIsCurrent: () => true, openPath };
    expect(await openCodeOriginal(input, deps)).toEqual({ success: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(target);
    openPath.mockClear();
    expect(await openCodeOriginal(input, { ...deps, isPathAllowed: p => p !== target })).toEqual({ success: false });
    expect(await openCodeOriginal(input, { ...deps, managedCopyRoots: [parent] })).toEqual({ success: false });
    await fs.unlink(file);
    for (const missing of new Set([input, file])) {
      expect(await openCodeOriginal(missing, deps)).toEqual({ success: false });
    }
    expect(openPath).not.toHaveBeenCalled();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('reports native preview failures once per code without logging or returning private details', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-preview-'));
  try {
    warn.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    const file = path.join(dir, 'private.sql');
    await fs.writeFile(file, '');
    const openPath = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce(`No association for ${file}`)
      .mockResolvedValueOnce(`No association for ${file}`)
      .mockRejectedValueOnce(new Error(`Failed to open ${file}`))
      .mockImplementationOnce(() => { throw new Error(file); })
      .mockResolvedValueOnce('No association');
    const deps = { managedCopyRoots: [], isPathAllowed: () => true, requestIsCurrent: () => true, openPath };
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await openCodeOriginal(file, deps)).toEqual({ success: false });
    }
    expect(openPath).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls).toEqual([
      ['preview-original native open failed', { code: 'NATIVE_OPEN_ERROR' }],
      ['preview-original native open failed', { code: 'NATIVE_OPEN_EXCEPTION' }],
    ]);
    vi.advanceTimersByTime(60_000);
    expect(await openCodeOriginal(file, deps)).toEqual({ success: false });
    expect(warn).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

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

describe('isLocalOriginalFile', () => {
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
    expect(isLocalOriginalFile(input, resolved, roots, 'win32')).toBe(expected);
  });
});

it.each([
  ['linux', '/custom/profile', '/project/remote-file-cache/archive.zip', true],
  ['linux', '/custom/profile', '/custom/profile/chat-attachment-cache/owner/file.zip', false],
  ['linux', '/custom/profile', '/custom/profile/Remote-File-Cache/file.zip', true],
  ['darwin', '/Users/a/Library/Application Support/Cindy', '/Users/a/Library/Application Support/Cindy/remote-file-cache/a.dmg', false],
  ['darwin', '/Users/a/Library/Application Support/Cindy', '/Users/a/Library/Application Support/Cindy/chat-attachment-cache/owner/abc.dmg', false],
  ['win32', 'D:\\Custom Data', 'd:/CUSTOM DATA/Remote-file-cache/file.zip', false],
  ['win32', 'D:\\Custom Data', '\\\\?\\D:\\Custom Data\\chat-attachment-cache\\owner\\file.zip', false],
  ['win32', 'D:\\Custom Data', 'D:\\work\\Remote-file-cache\\file.zip', true],
] as const)('checks %s profile boundaries for %s against %s', (platform, profile, file, allowed) => {
  const roots = ['remote-file-cache', 'chat-attachment-cache'].map(dir => profile + '/' + dir);
  expect(isLocalOriginalFile(file, file, roots, platform)).toBe(allowed);
});

it('reveals only allowed originals even with a custom profile, percent fallback and directory aliases', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-reveal-'));
  try {
    const profile = path.join(dir, 'custom profile');
    const roots = ['remote-file-cache', 'chat-attachment-cache'].map(name => path.join(profile, name));
    const reveal = (file: string) => resolveChatFileForReveal(file, roots, () => true);
    for (const root of roots) {
      const local = path.join(dir, 'work', path.basename(root), 'archive 1.zip');
      const cached = path.join(root, 'owner', 'archive 1.zip');
      for (const file of [local, cached]) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, 'archive');
      }
      expect(await reveal(local)).toBe(local);
      expect(await reveal(local.replace('archive 1', 'archive%201'))).toBe(local);
      expect(await reveal(cached)).toBeNull();
      expect(await reveal(cached.replace('-cache', '-%63ache'))).toBeNull();
      expect(await resolveLocalOriginalForPluginOpen(local, local.replace('archive 1', 'archive%201'), roots, () => true)).toBeNull();
      expect(await reveal(cached.replace('archive 1', 'archive%201'))).toBeNull();
      expect(await resolveChatFileForReveal(local, roots, () => false)).toBeNull();
      const alias = path.join(dir, 'alias-' + path.basename(root));
      await fs.symlink(path.dirname(cached), alias, process.platform === 'win32' ? 'junction' : 'dir');
      expect(await reveal(path.join(alias, path.basename(cached)))).toBeNull();
    }
    expect(await reveal(dir)).toBeNull();
    expect(await reveal(path.join(dir, 'missing.zip'))).toBeNull();
    expect(await reveal('relative.zip')).toBeNull();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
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
