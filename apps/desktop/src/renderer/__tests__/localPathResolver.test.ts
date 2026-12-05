/**
 * localPathResolver.test.ts
 * ---------------------------------------------------------------------------
 * Pure-function unit tests for the markdown link / @-chip ref resolver shared
 * by MarkdownRenderer (F1) and UserMessage (F2).
 *
 * Covers the 22 baseline cases enumerated in the tech spec
 * (text-lightbox-trigger-extension-frontend.md M1 table) plus a small set of
 * defensive edge cases (trailing-slash cwd, double-slash, unicode filenames).
 */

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
    // .gltf 底层是 JSON;若 model 分支排在 text 判定之后会被 'text-local' 抢走。
    expect(classifyMarkdownHref('/abs/scene.gltf')).toBe('model-local');
  });

  // Trailing-separator paths classify as 'directory' so the renderer can
  // skip TextLightbox / ImageLightbox routing for folder refs.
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

  // Regression: in-document anchors and our internal deep-link schemes
  // must NOT classify as a local-file kind. classifyMarkdownLinkTarget already
  // peels these off upstream, so this is defensive — it keeps classifyMarkdownHref
  // correct in isolation and guards any direct caller.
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
    // Plain `#heading` never tripped HAS_EXT_RE, but `#v1.2` ends in `.2` and
    // would have misclassified as text-local before the `#` guard.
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
  // Directory classification removes the trailing slash: /E:/ reaches the
  // resolver as /E:. It must remain a drive root, never drive-relative E:.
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

  // Regression: authored Markdown links such as [source](/E:/demo) must use
  // the file owner's Windows path semantics, including in remote sessions.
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
    // 小写盘符同规则(#8726 实例里模型实际写的是 /d:/…)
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
    // Sanity: encoded space/Chinese/etc round-trips back through decodeURIComponent
    expect(resolveLocalPath('file:///abs/with%20space.png', '/cwd')).toBe(
      '/abs/with space.png',
    );
  });

  it('keeps raw path when file:// URL has an invalid percent sequence', () => {
    // Literal `%` in filenames ("100%完成.md", "%APPDATA%") is not a valid
    // escape — a bare decodeURIComponent throws URIError. Remote sessions
    // resolve chat hrefs synchronously during render, so a throw here used to
    // crash the whole route (react-router "URI malformed" error page).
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

  // A file URL's host names another machine. It used to be stripped to the
  // relative `nas/share/x.pdf`, which main joined onto the task folder and
  // suffix-searched the workspace for. localhost and the malformed
  // file://C:/ spelling keep naming a local path (localhost never a share). Hosts `.`/`..`/`?` (even
  // escaped) keep the relative pre-UNC text instead of a \\.\ or \\?\ device path.
  it.each([
    ['file://nas/share/x.pdf', 'C:\\proj', '\\\\nas\\share\\x.pdf'],
    ['file:////nas/share/x.pdf', 'C:/proj', '\\\\nas\\share\\x.pdf'],
    ['file:////repo/x.pdf', '/repo', '//repo/x.pdf'],
    ['file://nas/share/a%20b%2520.pdf', '/home/u', '\\\\nas\\share\\a b%20.pdf'],
    ['file://a%2Fb/share/x.pdf', 'C:\\proj', '\\\\a%2Fb\\share\\x.pdf'],
    ['file://localhost/C:/x.png', 'C:\\proj', 'C:/x.png'],
    ['file://LocalHost/abs/x.png', '/cwd', '/abs/x.png'],
    // localhost cannot name a share: extra leading separators stay a local path, not //nas.
    ['file://localhost//nas/share/x.png', 'C:\\proj', '/nas/share/x.png'],
    ['file://localhost/\\nas\\share\\x.png', 'C:\\proj', '/nas\\share\\x.png'],
    ['file://C:/x.png', 'C:\\proj', 'C:/x.png'],
    // Windows 盘符带多余前导斜杠(如 `file:////C:/...`)绝不可能是 UNC 主机名(主机名不能含 `:`),
    // 旧逻辑只剥 1 个 `/` 导致被误判成 `\\C:\...` 共享并跳过解析。最小失败输入：`file:////C:/proj/server.ts`。
    ['file:////C:/proj/server.ts', 'C:\\proj', 'C:/proj/server.ts'],
    ['file://///d:/proj/server.ts', 'C:\\proj', 'd:/proj/server.ts'],
    ['file:////C:', 'C:\\proj', 'C:/'],
    // POSIX 宿主下 `file:////C:/...` 表示绝对路径 `//C:/...`,不能剥成相对路径 `C:/...` 触发 workspace 拼接/BFS。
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

  // Regression: a model (e.g. Kimi K3) may emit a RELATIVE Read file_path;
  // the runtime resolves it against the session cwd and the Read succeeds,
  // but the preview/reveal IPCs require absolute paths — the chip click used
  // to fail with "Path must be absolute".

  it('joins a relative tool path onto a Windows workingDir', () => {
    expect(
      resolveToolFilePath('packages\\maker-core\\src\\env-builder.ts', 'E:\\github_code\\cindy'),
    ).toBe('E:\\github_code\\cindy\\packages\\maker-core\\src\\env-builder.ts');
  });

  it('joins a relative tool path onto a POSIX workingDir', () => {
    expect(resolveToolFilePath('src/a.ts', '/home/user/proj')).toBe('/home/user/proj/src/a.ts');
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
  // #7303: an explicit retry must reach the host's refresh option, not just
  // bypass this module's render cache (the real cache regression lives in main).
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

  // Real production lookup, including host allow-list checks. Windows CI
  // exercises the malformed /C:/ spelling; POSIX keeps native paths intact.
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
      // Stat the actual drive root on Windows; no files are created there.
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

  // A file://host link must never reach the workspace join / suffix BFS. A
  // POSIX owner cannot open a UNC share, so it is not found — even when the
  // task folder has a same-named host/share/... file (which used to open).
  // Windows owners stat the UNC path itself (a network lookup), so this
  // fixture runs on POSIX CI only.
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

  // Rendering must not contact a host named in message content (on Windows main
  // would stat \\nas\share, i.e. SMB + NTLM): render-time lookups and their
  // re-checks answer without IPC; an explicit open still asks main.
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

  // 四斜杠 Windows 盘符链接(`file:////C:/...`)必须走正常渲染期批量解析,不能被 isFileUrlHostHref
  // 当成 SMB 共享拦截掉。生产入口：resolveLocalPathSmartCached。最小失败输入：`file:////C:/proj/server.ts`。tier：unit。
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

  // F3: both IPC paths reach the production host decoder after file URL conversion.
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
    // The synchronous peek now returns that same result — this is what lets a
    // re-mounted reference paint its chip on the first render with no flash.
    expect(peekResolveLocalPathSmart('src/App.tsx', 'C:\\repo')).toEqual(first);

    const second = await resolveLocalPathSmartCached('src/App.tsx', 'C:\\repo');
    expect(second).toEqual(first);
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
  });

  it('batches different hrefs in one workingDir into a single resolvePathBatch IPC', async () => {
    // The whole point of the scheduler: one session switch mounts many refs,
    // but they collapse into ONE main-process walk.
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
    // One batch per workingDir.
    expect(resolvePathBatch).toHaveBeenCalledTimes(2);
  });

  it('falls back to legacy resolution when resolvePathBatch is unavailable', async () => {
    vi.stubGlobal('window', { electronAPI: {} });
    const r = await resolveLocalPathSmartCached('src/x.ts', '/repo');
    expect(r).toEqual({ status: 'none', fallbackAbsPath: '/repo/src/x.ts' });
  });

  // 否定重查还没返回时，这条结论被缓存容量（500 条）挤掉：同路径的普通查找要加入这次重查，
  // 不能再发一个不带 revalidateNegative 的查找，让两个结果互相覆盖。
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
  // ---- POSITIVES ----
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

  // ---- NEGATIVES (the whole reason this exists) ----
  it('rejects identifiers with no separator and no extension', () => {
    expect(looksLikeFilePath('useState')).toBe(false);
    expect(looksLikeFilePath('hello')).toBe(false);
  });

  it('rejects bare filename with extension but no separator', () => {
    // Intentional: too ambiguous — there could be many `package.json` in a
    // workspace. Caller can wrap in markdown link syntax for explicit intent.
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
    // /etc, /dev/null etc. are unix paths but not previewable text files in
    // the chat-message context — keep the false-positive surface tight.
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
    // looksLikeFilePath is a pure path-shape predicate; the image vs text
    // routing happens downstream so paths like `./logo.png` still light up.
    expect(looksLikeFilePath('./logo.png')).toBe(true);
    expect(looksLikeFilePath('C:\\images\\hero.jpg')).toBe(true);
  });

  it('rejects directory shapes (trailing separator)', () => {
    // Folder refs are not file paths — the renderer must not turn them into
    // TextLightbox triggers. Pre-fix, `C:\Users\` slipped through because
    // WIN_ABS_RE only checks the prefix.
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

/*
 * 测试价值（修复历史 → 性质）
 * - 生产入口与可观察结果：resolveLocalPath / toFileUrl / isFileUrlHostHref /
 *   normalizeMarkdownImageSrc / resolveKnownLocalFileHref / resolveLocalPathSmart(Cached) /
 *   revalidateNegativeLocalPathSmart；用户看到的是点击文件链接打开的路径、聊天内嵌图片
 *   加载的 xdt-file 路径、远程任务的媒体放行边界与「未命中再补查」的请求次数。
 * - Bug 依据：b65dfef3a92（四斜杠盘符 file URL）、422b44628ee / 8aba192d818 / 1b36ccdd1e9
 *   （/D:/ 与盘根拼写）、0fcba5e14ab（file URL 主机名 = UNC，不拼到任务目录）、
 *   1f63ff9c1a6 / 8d4d50797de（旧 xdt-file:/// 与 xdt-image:/// 归一）、db0d7ae40b8 /
 *   9dda388a9ec / 6130158014c / 1308a175a2f / 359a7a64434（媒体按来源放行）、
 *   72495a3d8cf / df3517c8552 / 5553f535a17（附件名特殊字符与显式目标）、
 *   0609a94a292 / 2a8652a173a（流式结束时进行中查找未命中要补查，同毫秒按「之前」处理）。
 * - 现有覆盖缺口：上方用例各钉一个具体拼写；这些修复反复出现在「同一路径的另一种拼写」
 *   和「另一个特殊字符」上，逐例枚举一直漏，这里按等价类与往返律生成输入。
 * - 最小失败输入：见各性质注释（如 `file:////C:/a` + Windows 任务目录、附件名 `%41`、
 *   查找发出与补查边界同一毫秒）。
 * - tier：unit（纯字符串与内存 stub，无 IO）。实测耗时：整文件约 1 秒。
 */
describe('properties from fix history', () => {
  const SEG_CHARS = [
    'a', 'B', 'z', '0', '9', ' ', '%', '#', '?', '&', '+', '=', '-', '_', '(', ')', '[', ']',
    "'", '!', '~', '@', ',', ';', '中', '文', '件', 'é', '😀',
    // Literal escape-shaped text in a real filename ("100%25.md", "a%20b.png") must survive
    // every decode boundary exactly once.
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
  // toFileUrl's own minimal encoding: the URL spelling the app writes itself.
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
        // Logical comparison: toFileUrl writes `/`, and a drive file URL is decoded to `/` form.
        expect(resolveLocalPath(toFileUrl(native), cwd)).toBe(p);
      }),
      opts(0x1a02),
    );
  });

  // Minimal failing input before b65dfef3a92: `file:////C:/a` with a Windows task folder.
  // Before 422b44628ee / 8aba192d818: raw `/C:/a` and `/C:` (drive root → `C:/`).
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

  // `/C:/x` is a legal POSIX path: the task's cwd decides, never the viewer's OS (422b44628ee).
  it('a POSIX file owner keeps every absolute raw href verbatim', () => {
    fc.assert(
      fc.property(fc.oneof(posixAbs, winAbsForward.map((p) => `/${p}`)), posixCwd, (href, cwd) => {
        expect(resolveLocalPath(href, cwd)).toBe(href);
      }),
      opts(0x1a05),
    );
  });

  // 0fcba5e14ab: `file://host/share/x` names another machine; joining it onto the task
  // folder (and suffix-searching the workspace) opened an unrelated local file.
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
        // Separator style is preserved; the segment algebra matches path.win32.
        expect(out.includes(sep === '/' ? '\\' : '/')).toBe(false);
        if (segs.includes('.') || segs.includes('..')) {
          expect(out.split(sep).join('\\')).toBe(path.win32.resolve(p));
        }
      }),
      opts(0x1a08),
    );
  });

  // 1f63ff9c1a6 / 8d4d50797de / 1b36ccdd1e9: every local spelling of an image reaches the
  // xdt-file bridge with exactly the literal path (raw paths are never URL-decoded; a file
  // URL or a legacy path-shaped URL is decoded exactly once).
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

  // db0d7ae40b8: a hostless xdt-image URL must never become a Windows SMB/WebDAV
  // (`\\host\share`) or device-namespace (`\??\`) read, however its slashes are encoded.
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

  // 1308a175a2f / 359a7a64434 / 9dda388a9ec / 6130158014c: path-carrying media load only once
  // ownership is known, and an SSH task never reads controller-local files outside its workdir.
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

  // 72495a3d8cf: attachment metadata is literal text; decoding it turned `%41.md` into
  // `A.md` and broke the match. df3517c8552 / 5553f535a17: explicit destinations keep
  // their own identity instead of being redirected to an attachment.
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

  // 72495a3d8cf: the renderer's fallback path and the main-process lookup must name the
  // same file — the main side decodes its href once, so a file URL reaching it raw was
  // refused as a URL scheme and a literal `%` was decoded twice.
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

  // 0609a94a292 / 2a8652a173a: when a stream ends (boundary) while a lookup is in flight and
  // that lookup turns out negative, one more pass is due iff the lookup was sent at or before
  // the boundary — the file may have been written after the walk passed its directory.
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
