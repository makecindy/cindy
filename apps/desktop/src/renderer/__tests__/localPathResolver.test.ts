import { afterEach, describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyMarkdownLinkTarget } from '@/lib/markdownTarget';

import {
  resolveWorkspacePath,
  resolveWorkspacePathBatch,
  safeDecodeHrefForLookup,
} from '../../main/pathResolver';

import { isSshRewritableMediaUrl } from '../../shared/remoteMediaUrl';
import {
  _clearSmartResolveCache,
  classifyMarkdownHref,
  isFileUrlHostHref,
  looksLikeDirectoryPath,
  looksLikeFilePath,
  normalizeMarkdownImageSrc,
  normalizeResolvedPathSegments,
  peekResolveLocalPathSmart,
  resolveKnownLocalFileHref,
  resolveLocalPath,
  resolveLocalPathSmart,
  resolveLocalPathSmartCached,
  resolveToolFilePath,
  revalidateNegativeLocalPathSmart,
  toFileUrl,
  toLocalFileUrl,
} from '@/lib/localPathResolver';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('classifyMarkdownHref', () => {
  it('returns external for undefined / empty', () => {
    expect(classifyMarkdownHref(undefined)).toBe('external');
    expect(classifyMarkdownHref('')).toBe('external');
  });

  it('returns external for http(s) URLs (priority over extension match)', () => {
    expect(classifyMarkdownHref('https://example.com')).toBe('external');
    expect(classifyMarkdownHref('http://example.com/a.png')).toBe('external');
  });

  it('returns external for plain word with no path/ext signal', () => {
    expect(classifyMarkdownHref('hello')).toBe('external');
  });

  it('returns text-local for bare filename with non-image extension', () => {
    expect(classifyMarkdownHref('App.tsx')).toBe('text-local');
  });

  it('returns image-local for bare filename with image extension (case-insensitive)', () => {
    expect(classifyMarkdownHref('logo.PNG')).toBe('image-local');
    expect(classifyMarkdownHref('photo.jpeg')).toBe('image-local');
  });

  it('returns text-local for relative path with text extension', () => {
    expect(classifyMarkdownHref('src/App.tsx')).toBe('text-local');
  });

  it('returns text-local for POSIX absolute text path', () => {
    expect(classifyMarkdownHref('/abs/x.md')).toBe('text-local');
  });

  it('returns text-local for Windows absolute path with backslash', () => {
    expect(classifyMarkdownHref('C:\\Users\\x.tsx')).toBe('text-local');
  });

  it('returns image-local for Windows absolute path with image extension', () => {
    expect(classifyMarkdownHref('C:/Users/x.png')).toBe('image-local');
  });

  it('returns image-local for file:// URL with Windows path + image ext', () => {
    expect(classifyMarkdownHref('file:///C:/a.png')).toBe('image-local');
  });

  it('returns image-local for file:// URL with POSIX path + svg', () => {
    expect(classifyMarkdownHref('file:///abs/a.svg')).toBe('image-local');
  });

  it('returns model-local for 3D model extensions (case-insensitive)', () => {
    expect(classifyMarkdownHref('/abs/character.glb')).toBe('model-local');
    expect(classifyMarkdownHref('~/Downloads/character.fbx')).toBe('model-local');
    expect(classifyMarkdownHref('C:\\models\\char.FBX')).toBe('model-local');
    expect(classifyMarkdownHref('assets/scene.GLB')).toBe('model-local');
  });

  it('returns model-local for .gltf — model check must beat the text fallback', () => {
    expect(classifyMarkdownHref('/abs/scene.gltf')).toBe('model-local');
  });

  it('returns directory for relative folder path with trailing slash', () => {
    expect(classifyMarkdownHref('src/components/')).toBe('directory');
    expect(classifyMarkdownHref('./docs/')).toBe('directory');
    expect(classifyMarkdownHref('../sibling/')).toBe('directory');
  });

  it('returns directory for POSIX absolute folder path', () => {
    expect(classifyMarkdownHref('/Users/me/dir/')).toBe('directory');
    expect(classifyMarkdownHref('/etc/')).toBe('directory');
  });

  it('returns directory for Windows absolute folder path', () => {
    expect(classifyMarkdownHref('C:\\Users\\')).toBe('directory');
    expect(classifyMarkdownHref('D:/projects/')).toBe('directory');
  });

  it('returns directory for file:// URL pointing at a folder', () => {
    expect(classifyMarkdownHref('file:///Users/me/dir/')).toBe('directory');
    expect(classifyMarkdownHref('file:///C:/Users/')).toBe('directory');
  });

  it('returns external for xdt-maker://session deep link (does not enter local branch)', () => {
    expect(
      classifyMarkdownHref('xdt-maker://session/123e4567-e89b-12d3-a456-426614174000'),
    ).toBe('external');
    expect(classifyMarkdownHref('xdt-maker://session-card/abc?wake=resumed')).toBe('external');
  });

  it('returns external for xdt-audio:// links', () => {
    expect(classifyMarkdownHref('xdt-audio://local/?path=%2Ftmp%2Ftts.mp3')).toBe('external');
  });

  it('returns external for in-document anchors, including dotted ones', () => {
    expect(classifyMarkdownHref('#section')).toBe('external');
    expect(classifyMarkdownHref('#v1.2')).toBe('external');
  });
});

describe('looksLikeDirectoryPath', () => {
  it('matches paths ending with forward slash', () => {
    expect(looksLikeDirectoryPath('src/')).toBe(true);
    expect(looksLikeDirectoryPath('src/components/')).toBe(true);
    expect(looksLikeDirectoryPath('/Users/me/')).toBe(true);
  });

  it('matches paths ending with backslash', () => {
    expect(looksLikeDirectoryPath('C:\\Users\\')).toBe(true);
    expect(looksLikeDirectoryPath('src\\')).toBe(true);
  });

  it('rejects paths without trailing separator', () => {
    expect(looksLikeDirectoryPath('src/App.tsx')).toBe(false);
    expect(looksLikeDirectoryPath('C:\\Users\\me\\file.txt')).toBe(false);
    expect(looksLikeDirectoryPath('App.tsx')).toBe(false);
  });

  it('rejects empty string', () => {
    expect(looksLikeDirectoryPath('')).toBe(false);
  });
});

describe('resolveLocalPath', () => {
  it.each([
    ['C:/repo', 'E:/'],
    ['/home/user', '/E:'],
  ])('preserves the root identity of /E:/ for %s', (cwd, expected) => {
    const target = classifyMarkdownLinkTarget('/E:/');
    expect(target.kind).toBe('local-candidate');
    if (target.kind === 'local-candidate') {
      expect(resolveLocalPath(target.href, cwd)).toBe(expected);
    }
  });

  it.each([
    ['E:/repo', '/E:/demo', 'E:/demo'],
    ['C:\\repo', '/E:\\demo\\a.ts', 'E:\\demo\\a.ts'],
    ['\\\\server\\share', '/E:/demo', 'E:/demo'],
    ['//server/share', '/E:/demo', 'E:/demo'],
    ['/home/user', '/E:/demo', '/E:/demo'],
    ['', '/E:/demo', '/E:/demo'],
    ['C:/repo', '/home/a.ts', '/home/a.ts'],
    ['C:/repo', '//server/share/a.ts', '//server/share/a.ts'],
    ['C:/repo', '//E:/demo', '//E:/demo'],
    ['C:/repo', '/d:/docs/app.tsx', 'd:/docs/app.tsx'],
  ])('resolves %s + %s without changing other path identities', (cwd, href, expected) => {
    expect(resolveLocalPath(href, cwd)).toBe(expected);
  });

  it('returns POSIX absolute href as-is regardless of cwd', () => {
    expect(resolveLocalPath('/abs/x.tsx', 'C:\\proj')).toBe('/abs/x.tsx');
  });

  it('returns Windows absolute href as-is regardless of cwd', () => {
    expect(resolveLocalPath('C:\\x\\a.tsx', '/cwd')).toBe('C:\\x\\a.tsx');
  });

  it('joins relative href with Windows-style cwd using backslashes', () => {
    expect(resolveLocalPath('src/App.tsx', 'C:\\proj')).toBe('C:\\proj\\src\\App.tsx');
  });

  it('joins relative href with POSIX cwd using forward slashes', () => {
    expect(resolveLocalPath('src/App.tsx', '/home/user')).toBe('/home/user/src/App.tsx');
  });

  it('strips file:// prefix and leading slash for Windows file URL', () => {
    expect(resolveLocalPath('file:///C:/x.png', '/cwd')).toBe('C:/x.png');
  });

  it('strips file:// prefix for POSIX file URL', () => {
    expect(resolveLocalPath('file:///abs/x.png', '/cwd')).toBe('/abs/x.png');
  });

  it('decodes percent-encoded segments inside file:// URL', () => {
    expect(resolveLocalPath('file:///abs/with%20space.png', '/cwd')).toBe(
      '/abs/with space.png',
    );
  });

  it('keeps raw path when file:// URL has an invalid percent sequence', () => {
    expect(resolveLocalPath('file:///abs/100%done.md', '/cwd')).toBe('/abs/100%done.md');
    expect(resolveLocalPath('file:///C:/x/%APPDATA%/a.txt', '/cwd')).toBe('C:/x/%APPDATA%/a.txt');
  });

  it('trims trailing separator on cwd before joining', () => {
    expect(resolveLocalPath('a.txt', '/home/user/')).toBe('/home/user/a.txt');
    expect(resolveLocalPath('a.txt', 'C:\\proj\\')).toBe('C:\\proj\\a.txt');
  });

  it('returns UNC share href as-is instead of joining it onto the cwd', () => {
    expect(resolveLocalPath('\\\\server\\share\\a.ts', 'C:\\proj')).toBe('\\\\server\\share\\a.ts');
  });

  it.each([
    ['file://nas/share/x.pdf', 'C:\\proj', '\\\\nas\\share\\x.pdf'],
    ['file:////nas/share/x.pdf', 'C:/proj', '\\\\nas\\share\\x.pdf'],
    ['file:////repo/x.pdf', '/repo', '//repo/x.pdf'],
    ['file://nas/share/a%20b%2520.pdf', '/home/u', '\\\\nas\\share\\a b%20.pdf'],
    ['file://a%2Fb/share/x.pdf', 'C:\\proj', '\\\\a%2Fb\\share\\x.pdf'],
    ['file://localhost/C:/x.png', 'C:\\proj', 'C:/x.png'],
    ['file://LocalHost/abs/x.png', '/cwd', '/abs/x.png'],
    ['file://localhost//nas/share/x.png', 'C:\\proj', '/nas/share/x.png'],
    ['file://localhost/\\nas\\share\\x.png', 'C:\\proj', '/nas\\share\\x.png'],
    ['file://C:/x.png', 'C:\\proj', 'C:/x.png'],
    ['file:////C:/proj/server.ts', 'C:\\proj', 'C:/proj/server.ts'],
    ['file://///d:/proj/server.ts', 'C:\\proj', 'd:/proj/server.ts'],
    ['file:////C:', 'C:\\proj', 'C:/'],
    ['file:////C:/proj/server.ts', '/repo', '//C:/proj/server.ts'],
    ['file:////C:', '/repo', '//C:'],
    ['file://./docs/a.md', 'C:\\proj', './docs/a.md'],
    ['file://%3F/C:/x.png', 'C:\\proj', '?/C:/x.png'],
  ])('maps %s (cwd %s) to %s', (href, cwd, expected) => {
    expect(resolveLocalPath(href, cwd)).toBe(expected);
  });
});

describe('resolveToolFilePath (agent tool-input path absolutizer)', () => {
  it('preserves literal absolute tool paths instead of applying Markdown drive compatibility', () => {
    expect(resolveToolFilePath('/E:/demo/a.ts', 'E:/repo')).toBe('/E:/demo/a.ts');
  });

  it('joins a relative tool path onto a Windows workingDir', () => {
    expect(
      resolveToolFilePath('packages\\maker-core\\src\\env-builder.ts', 'E:\\github_code\\cindy'),
    ).toBe('E:\\github_code\\cindy\\packages\\maker-core\\src\\env-builder.ts');
  });

  it('joins a relative tool path onto a POSIX workingDir', () => {
    expect(resolveToolFilePath('src/a.ts', '/home/user/proj')).toBe('/home/user/proj/src/a.ts');
    expect(resolveToolFilePath('./src/a.ts', '/home/user/proj')).toBe('/home/user/proj/src/a.ts');
    expect(resolveToolFilePath('.\\a.ts', 'E:\\repo')).toBe('E:\\repo\\a.ts');
    expect(resolveToolFilePath('.env', '/home/user/proj')).toBe('/home/user/proj/.env');
    expect(resolveToolFilePath('../a.ts', '/home/user/proj')).toBe('/home/user/proj/../a.ts');
  });

  it('normalizes forward slashes in the tool path when workingDir is Windows-style', () => {
    expect(resolveToolFilePath('packages/maker-core/a.ts', 'E:\\repo')).toBe(
      'E:\\repo\\packages\\maker-core\\a.ts',
    );
  });

  it('passes absolute paths through untouched (POSIX / drive-letter / UNC)', () => {
    expect(resolveToolFilePath('/abs/x.ts', 'C:\\proj')).toBe('/abs/x.ts');
    expect(resolveToolFilePath('C:\\x\\a.ts', '/cwd')).toBe('C:\\x\\a.ts');
    expect(resolveToolFilePath('\\\\server\\share\\a.ts', 'C:\\proj')).toBe(
      '\\\\server\\share\\a.ts',
    );
  });

  it('returns the raw path unchanged when workingDir is empty (outside chat stream)', () => {
    expect(resolveToolFilePath('src/a.ts', '')).toBe('src/a.ts');
    expect(resolveToolFilePath('', 'C:\\proj')).toBe('');
  });
});

describe('resolveLocalPathSmart', () => {
  it('passes explicit refresh through the existing resolution IPC', async () => {
    const resolvePath = vi.fn().mockResolvedValue({ status: 'none', candidates: [] });
    vi.stubGlobal('window', { electronAPI: { resolvePath } });
    await resolveLocalPathSmart('report.pdf', '/repo', { refresh: true });
    expect(resolvePath).toHaveBeenCalledWith({ href: 'report.pdf', workingDir: '/repo', refresh: true });
  });

  it('passes decoded native paths to the main-process resolver for file URLs', async () => {
    const resolvePath = vi.fn().mockResolvedValue({
      status: 'unique',
      candidates: ['C:\\repo\\src\\App.tsx'],
    });
    vi.stubGlobal('window', { electronAPI: { resolvePath } });

    await expect(resolveLocalPathSmart('file:///C:/repo/src/App.tsx', 'C:\\repo')).resolves.toEqual({
      status: 'unique',
      absPath: 'C:\\repo\\src\\App.tsx',
    });
    expect(resolvePath).toHaveBeenCalledWith({
      href: 'C:/repo/src/App.tsx',
      workingDir: 'C:\\repo',
    });
  });
});

describe('file URL decoding across renderer and main', () => {
  afterEach(() => {
    _clearSmartResolveCache();
  });

  it('resolves slash-prefixed drive directories in direct and batched lookups without bypassing permissions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-drive-link-'));
    const target = path.join(root, 'source');
    fs.mkdirSync(target);
    const href = process.platform === 'win32' ? `/${target.replace(/\\/g, '/')}` : target;
    let allowed = true;
    const isPathAllowed = vi.fn((_absPath: string) => allowed);
    vi.stubGlobal('window', { electronAPI: {
      resolvePath: ({ href: lookup, workingDir }: { href: string; workingDir: string }) =>
        resolveWorkspacePath(lookup, workingDir, { isPathAllowed }),
      resolvePathBatch: ({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
        resolveWorkspacePathBatch(hrefs, workingDir, { isPathAllowed }),
    } });
    try {
      for (const canAccess of [true, false]) {
        allowed = canAccess;
        isPathAllowed.mockClear();
        _clearSmartResolveCache();
        const results = [
          await resolveLocalPathSmart(href, root, { refresh: true }),
          await resolveLocalPathSmartCached(href, root),
        ];
        for (const result of results) {
          expect(result.status).toBe(canAccess ? 'unique' : 'none');
          if (result.status === 'unique') {
            expect(result.kind).toBe('directory');
            expect(path.normalize(result.absPath)).toBe(target);
          }
        }
        expect(isPathAllowed).toHaveBeenCalled();
        for (const [candidate] of isPathAllowed.mock.calls) {
          expect(path.normalize(candidate)).toBe(target);
        }
      }
      if (process.platform === 'win32') {
        allowed = true;
        const driveRoot = path.parse(root).root;
        const rootTarget = classifyMarkdownLinkTarget(`/${driveRoot.replace(/\\/g, '/')}`);
        expect(rootTarget.kind).toBe('local-candidate');
        if (rootTarget.kind === 'local-candidate') {
          const results = [
            await resolveLocalPathSmart(rootTarget.href, root),
            await resolveLocalPathSmartCached(rootTarget.href, root),
          ];
          for (const result of results) {
            expect(result.status).toBe('unique');
            if (result.status === 'unique') {
              expect(result.kind).toBe('directory');
              expect(path.normalize(result.absPath)).toBe(driveRoot);
            }
          }
        }
      }
      fs.rmdirSync(target);
      await expect(resolveLocalPathSmart(href, root, { refresh: true })).resolves.toMatchObject({ status: 'none' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not open a same-named workspace file for a file://host link',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-unc-link-'));
      fs.mkdirSync(path.join(root, 'nas', 'share'), { recursive: true });
      fs.writeFileSync(path.join(root, 'nas', 'share', 'x.pdf'), '%PDF');
      vi.stubGlobal('window', { electronAPI: {
        resolvePath: ({ href, workingDir }: { href: string; workingDir: string }) =>
          resolveWorkspacePath(href, workingDir),
        resolvePathBatch: ({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
          resolveWorkspacePathBatch(hrefs, workingDir),
      } });
      try {
        for (const href of ['file://nas/share/x.pdf', '\\\\nas\\share\\x.pdf']) {
          _clearSmartResolveCache();
          const expected = { status: 'none', fallbackAbsPath: '\\\\nas\\share\\x.pdf' };
          await expect(resolveLocalPathSmart(href, root, { refresh: true })).resolves.toEqual(expected);
          await expect(resolveLocalPathSmartCached(href, root)).resolves.toEqual(expected);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['file://nas/share/x.pdf', 'file:////nas/share/x.pdf', 'file:///\\nas/share/x.pdf'])('looks up shared URL %s in main only on an explicit open', async (href) => {
    const resolvePath = vi.fn().mockResolvedValue({ status: 'none', candidates: [] });
    const resolvePathBatch = vi.fn().mockResolvedValue({});
    vi.stubGlobal('window', { electronAPI: { resolvePath, resolvePathBatch } });
    const absPath = resolveLocalPath(href, 'C:\\proj');
    const none = { status: 'none', fallbackAbsPath: absPath };

    await expect(resolveLocalPathSmartCached(href, 'C:\\proj')).resolves.toEqual(none);
    await expect(revalidateNegativeLocalPathSmart(href, 'C:\\proj', Date.now())).resolves.toEqual(none);
    expect(resolvePathBatch).not.toHaveBeenCalled();

    await expect(resolveLocalPathSmart(href, 'C:\\proj', { refresh: true })).resolves.toEqual(none);
    expect(resolvePath).toHaveBeenCalledWith({ href: absPath, workingDir: 'C:\\proj', refresh: true });
  });

  it('resolves four-slash Windows drive file URLs in render-time batch lookup instead of treating them as UNC shares', async () => {
    const resolvePathBatch = vi.fn().mockResolvedValue({
      'C:/proj/server.ts': { status: 'unique', candidates: ['C:\\proj\\server.ts'], kind: 'file' },
    });
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });

    await expect(resolveLocalPathSmartCached('file:////C:/proj/server.ts', 'C:\\proj')).resolves.toEqual({
      status: 'unique',
      absPath: 'C:\\proj\\server.ts',
      kind: 'file',
    });
    expect(resolvePathBatch).toHaveBeenCalledWith({
      hrefs: ['C:/proj/server.ts'],
      workingDir: 'C:\\proj',
    });
  });

  it.each([
    ['file:///C:/project/a%2520b.pdf', 'C:/project/a%20b.pdf'],
    ['file:///project/a%2520b.pdf', '/project/a%20b.pdf'],
    ['file:///project/report%23final.pdf', '/project/report#final.pdf'],
  ])('preserves the literal target of %s for direct and batched lookup', async (href, expected) => {
    const resolvePath = vi.fn().mockResolvedValue({ status: 'none', candidates: [] });
    const resolvePathBatch = vi.fn().mockResolvedValue({});
    vi.stubGlobal('window', { electronAPI: { resolvePath, resolvePathBatch } });

    await resolveLocalPathSmart(href, '/project', { refresh: true });
    await resolveLocalPathSmartCached(href, '/project');

    expect([
      safeDecodeHrefForLookup(resolvePath.mock.calls[0][0].href),
      safeDecodeHrefForLookup(resolvePathBatch.mock.calls[0][0].hrefs[0]),
    ]).toEqual([expected, expected]);
  });

  it('resolves a literal percent filename through the renderer and main production entry points', async () => {
    let root: string | undefined;

    try {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-renderer-path-'));
      const target = path.join(root, 'a%20b.pdf');
      fs.writeFileSync(target, '%PDF');
      const href = toFileUrl(target);

      const resolvePath = vi.fn(({ href: lookupHref, workingDir }: { href: string; workingDir: string }) =>
        resolveWorkspacePath(lookupHref, workingDir));
      const resolvePathBatch = vi.fn(({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
        resolveWorkspacePathBatch(hrefs, workingDir));
      vi.stubGlobal('window', { electronAPI: { resolvePath, resolvePathBatch } });

      const direct = await resolveLocalPathSmart(href, root, { refresh: true });
      expect(direct.status).toBe('unique');
      if (direct.status === 'unique') {
        expect(direct.kind).toBe('file');
        expect(path.normalize(direct.absPath)).toBe(path.normalize(target));
      }

      const batch = await resolveLocalPathSmartCached(href, root);
      expect(batch.status).toBe('unique');
      if (batch.status === 'unique') {
        expect(batch.kind).toBe('file');
        expect(path.normalize(batch.absPath)).toBe(path.normalize(target));
      }
    } finally {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resolveLocalPathSmartCached + peekResolveLocalPathSmart (renderer cache + batch)', () => {
  afterEach(() => {
    _clearSmartResolveCache();
  });

  it('returns undefined on a cold peek', () => {
    expect(peekResolveLocalPathSmart('src/App.tsx', 'C:\\repo')).toBeUndefined();
  });

  it('caches the result so a second lookup hits without a second IPC', async () => {
    const resolvePathBatch = vi.fn().mockResolvedValue({
      'src/App.tsx': {
        status: 'unique',
        candidates: ['C:\\repo\\apps\\desktop\\src\\App.tsx'],
      },
    });
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });

    const first = await resolveLocalPathSmartCached('src/App.tsx', 'C:\\repo');
    expect(first).toEqual({
      status: 'unique',
      absPath: 'C:\\repo\\apps\\desktop\\src\\App.tsx',
    });
    expect(peekResolveLocalPathSmart('src/App.tsx', 'C:\\repo')).toEqual(first);

    const second = await resolveLocalPathSmartCached('src/App.tsx', 'C:\\repo');
    expect(second).toEqual(first);
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
  });

  it('batches different hrefs in one workingDir into a single resolvePathBatch IPC', async () => {
    const resolvePathBatch = vi
      .fn()
      .mockImplementation(({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
        Promise.resolve(
          Object.fromEntries(
            hrefs.map((h) => [h, { status: 'unique', candidates: [`${workingDir}/${h}`] }]),
          ),
        ),
      );
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });

    const [a, b, c] = await Promise.all([
      resolveLocalPathSmartCached('src/A.tsx', '/repo'),
      resolveLocalPathSmartCached('src/B.tsx', '/repo'),
      resolveLocalPathSmartCached('src/C.tsx', '/repo'),
    ]);
    expect(a).toEqual({ status: 'unique', absPath: '/repo/src/A.tsx' });
    expect(b).toEqual({ status: 'unique', absPath: '/repo/src/B.tsx' });
    expect(c).toEqual({ status: 'unique', absPath: '/repo/src/C.tsx' });
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
    expect(resolvePathBatch.mock.calls[0][0].hrefs).toEqual(
      expect.arrayContaining(['src/A.tsx', 'src/B.tsx', 'src/C.tsx']),
    );
  });

  it('de-dups concurrent lookups of the same key into one batch entry', async () => {
    const resolvePathBatch = vi.fn().mockResolvedValue({
      'missing.ts': { status: 'none', candidates: [] },
    });
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });

    const [a, b] = await Promise.all([
      resolveLocalPathSmartCached('missing.ts', '/repo'),
      resolveLocalPathSmartCached('missing.ts', '/repo'),
    ]);
    expect(a).toEqual(b);
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
  });

  it('caches none-results too so unresolvable refs stop re-searching', async () => {
    const resolvePathBatch = vi.fn().mockResolvedValue({
      'ghost/x.ts': { status: 'none', candidates: [] },
    });
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });

    await resolveLocalPathSmartCached('ghost/x.ts', '/repo');
    expect(peekResolveLocalPathSmart('ghost/x.ts', '/repo')).toEqual({
      status: 'none',
      fallbackAbsPath: '/repo/ghost/x.ts',
    });
    await resolveLocalPathSmartCached('ghost/x.ts', '/repo');
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
  });

  it('keys by (workingDir, href) — different dirs flush as separate batches', async () => {
    const resolvePathBatch = vi
      .fn()
      .mockImplementation(({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
        Promise.resolve(
          Object.fromEntries(
            hrefs.map((h) => [h, { status: 'unique', candidates: [`${workingDir}/${h}`] }]),
          ),
        ),
      );
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });

    const [a, b] = await Promise.all([
      resolveLocalPathSmartCached('x.ts', '/a'),
      resolveLocalPathSmartCached('x.ts', '/b'),
    ]);
    expect(a).toEqual({ status: 'unique', absPath: '/a/x.ts' });
    expect(b).toEqual({ status: 'unique', absPath: '/b/x.ts' });
    expect(resolvePathBatch).toHaveBeenCalledTimes(2);
  });

  it('falls back to legacy resolution when resolvePathBatch is unavailable', async () => {
    vi.stubGlobal('window', { electronAPI: {} });
    const r = await resolveLocalPathSmartCached('src/x.ts', '/repo');
    expect(r).toEqual({ status: 'none', fallbackAbsPath: '/repo/src/x.ts' });
  });

  it('joins a negative re-check in flight after the cache dropped the entry', async () => {
    let answer!: (raw: Record<string, unknown>) => void;
    const resolvePathBatch = vi.fn(
      async ({ hrefs, revalidateNegative }: { hrefs: string[]; revalidateNegative?: boolean }) => {
        if (revalidateNegative) return new Promise<Record<string, unknown>>((resolve) => { answer = resolve; });
        return Object.fromEntries(hrefs.map((href) => [href, { status: 'none', candidates: [] }]));
      },
    );
    vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });
    await resolveLocalPathSmartCached('out/clip.mp4', '/task');
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start + 3_000);

    const recheck = revalidateNegativeLocalPathSmart('out/clip.mp4', '/task', start + 3_000);
    await Promise.resolve();
    await Promise.all(Array.from({ length: 500 }, (_, i) => resolveLocalPathSmartCached(`other-${i}.ts`, '/task')));
    expect(peekResolveLocalPathSmart('out/clip.mp4', '/task')).toBeUndefined();
    const calls = resolvePathBatch.mock.calls.length;

    const plain = resolveLocalPathSmartCached('out/clip.mp4', '/task');
    answer({ 'out/clip.mp4': { status: 'unique', candidates: ['/task/film/out/clip.mp4'] } });
    expect(await plain).toEqual({ status: 'unique', absPath: '/task/film/out/clip.mp4' });
    expect(await recheck).toEqual({ status: 'unique', absPath: '/task/film/out/clip.mp4' });
    expect(resolvePathBatch).toHaveBeenCalledTimes(calls);
    vi.restoreAllMocks();
  });
});

describe('resolveKnownLocalFileHref', () => {
  const file = {
    name: 'GitHub 身份治理与 AI-Native 工作流演进方案.docx',
    path: '/Users/me/Documents/GitHub 身份治理与 AI-Native 工作流演进方案.docx',
  };

  it('resolves model-authored bare attachment filename links', () => {
    expect(resolveKnownLocalFileHref(file.name, [file])).toBe(file.path);
  });

  it('resolves percent-encoded attachment filename links', () => {
    expect(resolveKnownLocalFileHref(encodeURIComponent(file.name), [file])).toBe(file.path);
  });

  it('resolves links whose basename matches the attachment path', () => {
    expect(resolveKnownLocalFileHref(`docs/${file.name}`, [file])).toBe(file.path);
  });

  it('does not resolve duplicate attachment basenames', () => {
    expect(resolveKnownLocalFileHref('a.docx', [
      { name: 'a.docx', path: '/tmp/one/a.docx' },
      { name: 'a.docx', path: '/tmp/two/a.docx' },
    ])).toBeNull();
  });

  it('returns null when no attachment matches', () => {
    expect(resolveKnownLocalFileHref('missing.docx', [file])).toBeNull();
  });

  it('matches case-insensitively (Windows / macOS-default FS friendly)', () => {
    const mixedCase = {
      name: 'Report.DOCX',
      path: 'C:\\Users\\me\\Documents\\Report.DOCX',
    };
    expect(resolveKnownLocalFileHref('report.docx', [mixedCase])).toBe(mixedCase.path);
    expect(resolveKnownLocalFileHref('REPORT.DOCX', [mixedCase])).toBe(mixedCase.path);
  });
});

describe('looksLikeFilePath (inline-code path detector)', () => {
  it('matches Windows absolute path with backslash', () => {
    expect(looksLikeFilePath('E:\\AIWork\\claude-use\\20mb_file.txt')).toBe(true);
    expect(looksLikeFilePath('C:\\Users\\me\\foo.tsx')).toBe(true);
  });

  it('matches Windows absolute path with forward slash', () => {
    expect(looksLikeFilePath('D:/projects/app.ts')).toBe(true);
  });

  it('matches POSIX absolute path with file extension', () => {
    expect(looksLikeFilePath('/Users/me/notes.md')).toBe(true);
    expect(looksLikeFilePath('/home/user/script.sh')).toBe(true);
    expect(looksLikeFilePath('/abs/x.tsx')).toBe(true);
  });

  it('matches relative path with separator + extension', () => {
    expect(looksLikeFilePath('src/App.tsx')).toBe(true);
    expect(looksLikeFilePath('./foo.md')).toBe(true);
    expect(looksLikeFilePath('../sibling/foo.json')).toBe(true);
    expect(looksLikeFilePath('apps/desktop/src/index.ts')).toBe(true);
  });

  it('matches paths with backslash separator (Windows-style relative)', () => {
    expect(looksLikeFilePath('src\\App.tsx')).toBe(true);
  });

  it('rejects identifiers with no separator and no extension', () => {
    expect(looksLikeFilePath('useState')).toBe(false);
    expect(looksLikeFilePath('hello')).toBe(false);
  });

  it('rejects bare filename with extension but no separator', () => {
    expect(looksLikeFilePath('package.json')).toBe(false);
    expect(looksLikeFilePath('App.tsx')).toBe(false);
  });

  it('rejects shell commands and flags (whitespace)', () => {
    expect(looksLikeFilePath('npm run build')).toBe(false);
    expect(looksLikeFilePath('--filter desktop')).toBe(false);
    expect(looksLikeFilePath('git commit -m "msg"')).toBe(false);
  });

  it('rejects URL-scheme strings', () => {
    expect(looksLikeFilePath('https://example.com/foo.json')).toBe(false);
    expect(looksLikeFilePath('http://localhost:3000/app.ts')).toBe(false);
    expect(looksLikeFilePath('file:///abs/x.md')).toBe(false);
    expect(looksLikeFilePath('git+ssh://host/repo.git')).toBe(false);
  });

  it('rejects POSIX absolute paths without file extension', () => {
    expect(looksLikeFilePath('/etc')).toBe(false);
    expect(looksLikeFilePath('/dev/null')).toBe(false);
    expect(looksLikeFilePath('/usr/local/bin')).toBe(false);
  });

  it('rejects SSH-style host:path strings (colon in middle)', () => {
    expect(looksLikeFilePath('user@host:path/foo.txt')).toBe(false);
  });

  it('rejects multi-line content', () => {
    expect(looksLikeFilePath('src/App.tsx\nsecond line')).toBe(false);
  });

  it('rejects empty string', () => {
    expect(looksLikeFilePath('')).toBe(false);
  });

  it('matches image paths too — caller decides routing via classifyMarkdownHref', () => {
    expect(looksLikeFilePath('./logo.png')).toBe(true);
    expect(looksLikeFilePath('C:\\images\\hero.jpg')).toBe(true);
  });

  it('rejects directory shapes (trailing separator)', () => {
    expect(looksLikeFilePath('src/components/')).toBe(false);
    expect(looksLikeFilePath('./docs/')).toBe(false);
    expect(looksLikeFilePath('../sibling/')).toBe(false);
    expect(looksLikeFilePath('/Users/me/dir/')).toBe(false);
    expect(looksLikeFilePath('C:\\Users\\')).toBe(false);
    expect(looksLikeFilePath('D:/projects/')).toBe(false);
    expect(looksLikeFilePath('src\\')).toBe(false);
  });
});

describe('toFileUrl', () => {
  it('converts POSIX absolute path to file:///', () => {
    expect(toFileUrl('/abs/x.png')).toBe('file:///abs/x.png');
  });

  it('converts Windows path with forward slashes to file:///', () => {
    expect(toFileUrl('C:/x/a.png')).toBe('file:///C:/x/a.png');
  });

  it('normalizes backslashes to forward slashes', () => {
    expect(toFileUrl('C:\\x\\a.png')).toBe('file:///C:/x/a.png');
  });

  it('percent-encodes space in path segment', () => {
    expect(toFileUrl('/abs/with space.png')).toBe('file:///abs/with%20space.png');
  });
});

describe('toLocalFileUrl', () => {
  it('adds an encoded revision without changing the encoded file path', () => {
    expect(toLocalFileUrl('/abs/icon image.png', '12:34.5')).toBe(
      'xdt-file://local/?path=%2Fabs%2Ficon%20image.png&v=12%3A34.5',
    );
  });
});

describe('properties from fix history', () => {
  const SEG_CHARS = [
    'a', 'B', 'z', '0', '9', ' ', '%', '#', '?', '&', '+', '=', '-', '_', '(', ')', '[', ']',
    "'", '!', '~', '@', ',', ';', '中', '文', '件', 'é', '😀',
    '%20', '%41', '%2F', '%25',
  ];
  const segment = fc
    .array(fc.constantFrom(...SEG_CHARS), { minLength: 1, maxLength: 8 })
    .map((chars) => chars.join(''))
    .filter((s) => s !== '.' && s !== '..');
  const segments = fc.array(segment, { minLength: 1, maxLength: 4 });
  const posixAbs = segments.map((segs) => `/${segs.join('/')}`);
  const driveLetter = fc.constantFrom('C', 'D', 'e', 'Z');
  const winAbsForward = fc.tuple(driveLetter, segments).map(([d, segs]) => `${d}:/${segs.join('/')}`);
  const winCwd = fc.constantFrom('C:\\Users\\me\\repo', 'D:/work/proj', 'C:\\');
  const posixCwd = fc.constantFrom('/Users/me/repo', '/home/u/w/', '/');
  const urlEncodePath = (p: string) => p.replace(/[ #?%]/g, (c) => encodeURIComponent(c));
  const opts = (seed: number, numRuns = 200) => ({ seed, numRuns });

  it('file URL round-trip: resolveLocalPath(toFileUrl(p)) === p for POSIX and drive paths', () => {
    fc.assert(
      fc.property(posixAbs, posixCwd, (p, cwd) => {
        expect(resolveLocalPath(toFileUrl(p), cwd)).toBe(p);
      }),
      opts(0x1a01),
    );
    fc.assert(
      fc.property(winAbsForward, fc.boolean(), winCwd, (p, backslashes, cwd) => {
        const native = backslashes ? p.replace(/\//g, '\\') : p;
        expect(resolveLocalPath(toFileUrl(native), cwd)).toBe(p);
      }),
      opts(0x1a02),
    );
  });

  it('every spelling of a Windows drive path resolves to the same path for a Windows file owner', () => {
    fc.assert(
      fc.property(winAbsForward, winCwd, (p, cwd) => {
        const enc = urlEncodePath(p);
        const spellings = [
          p,
          `/${p}`,
          `file:///${enc}`,
          `file:////${enc}`,
          `file://${enc}`,
          `file://localhost/${enc}`,
        ];
        expect(spellings.map((href) => [href, resolveLocalPath(href, cwd)])).toEqual(spellings.map((href) => [href, p]));
      }),
      opts(0x1a03),
    );
  });

  it('every spelling of a Windows drive root resolves to `X:/`, never the drive-relative `X:`', () => {
    fc.assert(
      fc.property(driveLetter, winCwd, (d, cwd) => {
        const roots = [`/${d}:`, `file:///${d}:`, `file:////${d}:`, `file:///${d}:/`];
        expect(roots.map((href) => [href, resolveLocalPath(href, cwd)])).toEqual(roots.map((href) => [href, `${d}:/`]));
      }),
      opts(0x1a04, 20),
    );
  });

  it('a POSIX file owner keeps every absolute raw href verbatim', () => {
    fc.assert(
      fc.property(fc.oneof(posixAbs, winAbsForward.map((p) => `/${p}`)), posixCwd, (href, cwd) => {
        expect(resolveLocalPath(href, cwd)).toBe(href);
      }),
      opts(0x1a05),
    );
  });

  it('a file URL with a host resolves to that UNC share and is never looked up at render time', () => {
    const host = fc
      .stringMatching(/^[a-z0-9][a-z0-9-]{0,9}$/)
      .filter((h) => h !== 'localhost');
    fc.assert(
      fc.property(host, segments, fc.oneof(posixCwd, winCwd), (h, segs, cwd) => {
        const href = `file://${h}/${segs.map(urlEncodePath).join('/')}`;
        expect(resolveLocalPath(href, cwd)).toBe(`\\\\${h}\\${segs.join('\\')}`);
        expect(isFileUrlHostHref(href, cwd)).toBe(true);
      }),
      opts(0x1a06),
    );
  });

  it('normalizeResolvedPathSegments matches the platform path algebra and is idempotent', () => {
    const dotty = fc.array(fc.constantFrom('a', 'b c', '.', '..', '中'), { minLength: 1, maxLength: 6 });
    fc.assert(
      fc.property(dotty, (segs) => {
        const p = `/${segs.join('/')}`;
        const out = normalizeResolvedPathSegments(p);
        expect(normalizeResolvedPathSegments(out)).toBe(out);
        if (segs.includes('.') || segs.includes('..')) expect(out).toBe(path.posix.resolve(p));
      }),
      opts(0x1a07),
    );
    fc.assert(
      fc.property(driveLetter, dotty, fc.constantFrom('/', '\\'), (d, segs, sep) => {
        const p = `${d}:${sep}${segs.join(sep)}`;
        const out = normalizeResolvedPathSegments(p);
        expect(normalizeResolvedPathSegments(out)).toBe(out);
        expect(out.includes(sep === '/' ? '\\' : '/')).toBe(false);
        if (segs.includes('.') || segs.includes('..')) {
          expect(out.split(sep).join('\\')).toBe(path.win32.resolve(p));
        }
      }),
      opts(0x1a08),
    );
  });

  it('local image spellings all carry the literal path to the xdt-file bridge', () => {
    const pathParam = (url: string | undefined) => (url ? new URL(url).searchParams.get('path') : null);
    fc.assert(
      fc.property(fc.oneof(posixAbs, winAbsForward), fc.option(fc.stringMatching(/^[0-9a-z:.]{1,6}$/)), (p, rev) => {
        const cwd = /^[A-Za-z]:/.test(p) ? 'C:\\repo' : '/repo';
        const enc = urlEncodePath(p);
        const legacy = `${p.startsWith('/') ? '' : '/'}${enc}${rev ? `?v=${rev}` : ''}`;
        const spellings = [p, toFileUrl(p), `xdt-file://${legacy}`, `xdt-image://${legacy}`];
        if (!p.startsWith('/')) spellings.push(`/${p}`);
        expect(spellings.map((src) => [src, pathParam(normalizeMarkdownImageSrc(src, cwd, true))])).toEqual(
          spellings.map((src) => [src, p]),
        );
        if (rev) {
          expect(new URL(normalizeMarkdownImageSrc(`xdt-file://${legacy}`, cwd, true)!).searchParams.get('v')).toBe(rev);
        }
      }),
      opts(0x1a09),
    );
  });

  it('hostless xdt-image never reaches the bridge with a network or device path', () => {
    const piece = fc.constantFrom('/', '\\', '%2F', '%5C', '%2f', '?', '%3F', '??', 'nas', 'C:', 'a.png', '.', '..');
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 6 }), (parts) => {
        const out = normalizeMarkdownImageSrc(`xdt-image:///${parts.join('')}`, '/repo', true);
        if (out === undefined || !out.startsWith('xdt-file://')) return;
        const localPath = new URL(out).searchParams.get('path') ?? '';
        expect(localPath).not.toMatch(/^[\\/]{2}|^[\\/]\?\?[\\/]/);
      }),
      opts(0x1a0a, 300),
    );
  });

  it('media ownership gate: pending ownership loads nothing local; SSH stays inside the workdir', () => {
    const sshWorkdir = fc.constantFrom('/srv/task', '/home/u/w/');
    fc.assert(
      fc.property(fc.oneof(posixAbs, segments), sshWorkdir, (pathOrSegs, workdir) => {
        const w = workdir.replace(/\/$/, '');
        const p = typeof pathOrSegs === 'string' ? pathOrSegs : `${w}/${pathOrSegs.join('/')}`;
        const spellings = [
          p,
          `xdt-file://${urlEncodePath(p)}`,
          `xdt-image://${urlEncodePath(p)}`,
          `xdt-audio://local/?path=${encodeURIComponent(p)}`,
          toFileUrl(p),
          `${w}/../${p.slice(1)}`,
          p.slice(1),
        ];
        const violations = spellings.flatMap((src) => {
          const found: string[] = [];
          if (/^xdt-(?:file|image):\/\/\/|^xdt-audio:\/\//.test(src) && normalizeMarkdownImageSrc(src, workdir, true, null) !== undefined) {
            found.push(`pending:${src}`);
          }
          const out = normalizeMarkdownImageSrc(src, workdir, true, { kind: 'ssh', remoteHostId: 'h', workdir });
          if (out && /^xdt-(?:file|audio):\/\//.test(out) && !isSshRewritableMediaUrl(out, workdir)) {
            found.push(`ssh:${src}`);
          }
          return found;
        });
        expect(violations).toEqual([]);
      }),
      opts(0x1a0b, 300),
    );
  });

  const NAME_CHARS = ['a', 'B', '0', ' ', '%', '%41', '#', '?', '(', ')', '[', ']', "'", '&', '+', '中', '文', '😀', '-', '.'];
  const attachmentName = fc
    .array(fc.constantFrom(...NAME_CHARS), { minLength: 1, maxLength: 10 })
    .map((c) => `${c.join('')}.docx`);

  it('attachment links match by literal basename, case-insensitively', () => {
    fc.assert(
      fc.property(attachmentName, fc.constantFrom('/Users/me/Downloads', 'C:\\Users\\me\\Downloads'), (n, dir) => {
        const file = { name: n, path: `${dir}${dir.includes('\\') ? '\\' : '/'}${n}` };
        const other = { name: `x${n}`, path: `${dir}/x${n}` };
        expect(resolveKnownLocalFileHref(encodeURIComponent(n), [file, other])).toBe(file.path);
        expect(resolveKnownLocalFileHref(encodeURIComponent(n.toUpperCase()), [other, file])).toBe(file.path);
      }),
      opts(0x1a0c),
    );
  });

  it('attachment matching never hijacks an explicit destination', () => {
    fc.assert(
      fc.property(attachmentName, fc.constantFrom('/Users/me/Downloads', 'C:\\Users\\me\\Downloads'), (n, dir) => {
        const file = { name: n, path: `${dir}${dir.includes('\\') ? '\\' : '/'}${n}` };
        for (const explicit of [`/tmp/${n}`, `C:/tmp/${n}`, `~/${n}`, `file:///tmp/${encodeURIComponent(n)}`]) {
          expect(resolveKnownLocalFileHref(explicit, [file])).toBeNull();
        }
      }),
      opts(0x1a0f),
    );
  });

  it('main-process lookup of a file URL decodes to the renderer fallback path', async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(posixAbs, winAbsForward), async (p) => {
        const cwd = /^[A-Za-z]:/.test(p) ? 'C:\\repo' : '/repo';
        const href = toFileUrl(p);
        let lookup: string | undefined;
        vi.stubGlobal('window', {
          electronAPI: {
            resolvePath: async ({ href: h }: { href: string }) => {
              lookup = h;
              return { status: 'none', candidates: [] };
            },
          },
        });
        const result = await resolveLocalPathSmart(href, cwd);
        expect(result).toEqual({ status: 'none', fallbackAbsPath: p });
        expect(safeDecodeHrefForLookup(lookup!)).toBe(p);
      }),
      opts(0x1a0d, 100),
    );
  });

  it('a negative in-flight lookup is re-checked exactly when it was sent no later than the boundary', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -3, max: 3 }), async (offset) => {
        _clearSmartResolveCache();
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(1_000_000);
          const settle: Array<() => void> = [];
          const resolvePathBatch = vi.fn(
            ({ hrefs }: { hrefs: string[] }) =>
              new Promise((resolve) => {
                settle.push(() =>
                  resolve(Object.fromEntries(hrefs.map((h) => [h, { status: 'none', candidates: [] }]))),
                );
              }),
          );
          vi.stubGlobal('window', { electronAPI: { resolvePathBatch } });
          const first = resolveLocalPathSmartCached('out/chart.png', '/repo');
          await Promise.resolve();
          await Promise.resolve();
          expect(resolvePathBatch).toHaveBeenCalledTimes(1);
          const recheck = revalidateNegativeLocalPathSmart('out/chart.png', '/repo', 1_000_000 + offset);
          settle.shift()!();
          await first;
          for (let i = 0; i < 5 && settle.length === 0; i++) await Promise.resolve();
          const expectedCalls = offset >= 0 ? 2 : 1;
          expect([offset, resolvePathBatch.mock.calls.length]).toEqual([offset, expectedCalls]);
          while (settle.length) settle.shift()!();
          await recheck;
        } finally {
          vi.useRealTimers();
          _clearSmartResolveCache();
        }
      }),
      opts(0x1a0e, 30),
    );
  });
});
