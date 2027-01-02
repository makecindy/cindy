import { describe, expect, it, vi } from 'vitest';

import {
  classifyInlineCodeTarget,
  decideRemoteLit,
  isAmbiguousPathShape,
  classifyMarkdownLinkTarget,
  looksLikeBareFileReference,
  markdownDocumentFallbacks,
  splitLocalLineSuffix,
} from '../lib/markdownTarget';

describe('splitLocalLineSuffix', () => {
  it('parses path:line and path:line:column for local references', () => {
    expect(splitLocalLineSuffix('apps/desktop/src/App.tsx:42')).toEqual({
      href: 'apps/desktop/src/App.tsx',
      line: 42,
    });
    expect(splitLocalLineSuffix('D:/AI/xdt-maker/a.ts:12:3')).toEqual({
      href: 'D:/AI/xdt-maker/a.ts',
      line: 12,
      column: 3,
    });
    expect(splitLocalLineSuffix('C:\\repo\\src\\App.tsx:100:2')).toEqual({
      href: 'C:\\repo\\src\\App.tsx',
      line: 100,
      column: 2,
    });
    expect(splitLocalLineSuffix('file:///C:/repo/src/App.tsx:9')).toEqual({
      href: 'file:///C:/repo/src/App.tsx',
      line: 9,
    });
    expect(splitLocalLineSuffix('apps/server/src/services/skills.ts:316-320')).toEqual({
      href: 'apps/server/src/services/skills.ts',
      line: 316,
    });
  });

  it('does not strip ports from http URLs', () => {
    expect(splitLocalLineSuffix('http://localhost:3000')).toEqual({
      href: 'http://localhost:3000',
    });
    expect(splitLocalLineSuffix('https://example.com/a.ts:42')).toEqual({
      href: 'https://example.com/a.ts:42',
    });
  });

  it.each([
    ['apps/desktop/src/App.tsx#L42', { href: 'apps/desktop/src/App.tsx', line: 42 }],
    ['/repo/.claude/skills/x/SKILL.md#L25-L36', { href: '/repo/.claude/skills/x/SKILL.md', line: 25 }],
    ['file:///C:/repo/server.ts#L90-150', { href: 'file:///C:/repo/server.ts', line: 90 }],
    ['file:///C:/repo/server.ts#L2699C5', { href: 'file:///C:/repo/server.ts', line: 2699, column: 5 }],
    ['file:///C:/repo/server.ts#L2699:5', { href: 'file:///C:/repo/server.ts', line: 2699, column: 5 }],
    ['file:///C:/repo/server.ts#L90C5-L150C20', { href: 'file:///C:/repo/server.ts', line: 90, column: 5 }],
    ['file:///C:/repo/server.ts#L90C5-90C20', { href: 'file:///C:/repo/server.ts', line: 90, column: 5 }],
    ['file:///repo/a.ts#L3', { href: 'file:///repo/a.ts', line: 3 }],
    ['/repo/a.ts#L36-L25', { href: '/repo/a.ts#L36-L25' }],
    ['/repo/a.ts#L36-25', { href: '/repo/a.ts#L36-25' }],
    ['/repo/a.ts#L12C10-L12C5', { href: '/repo/a.ts#L12C10-L12C5' }],
    ['/repo/a.ts#L12:5-L10:1', { href: '/repo/a.ts#L12:5-L10:1' }],
    ['/repo/a.md#section', { href: '/repo/a.md#section' }],
  ])('parses GitHub-style line anchor %s', (input, expected) => {
    expect(splitLocalLineSuffix(input)).toEqual(expected);
  });

  it('keeps # literal when fragments are disallowed', () => {
    expect(splitLocalLineSuffix('/repo/a.md#L3', false)).toEqual({ href: '/repo/a.md#L3' });
    expect(splitLocalLineSuffix('/repo/a.md#L3C5', false)).toEqual({ href: '/repo/a.md#L3C5' });
  });
});

describe('looksLikeBareFileReference', () => {
  it('accepts bare code filenames and rejects ordinary identifiers', () => {
    expect(looksLikeBareFileReference('MarkdownRenderer.tsx')).toBe(true);
    expect(looksLikeBareFileReference('package.json')).toBe(true);
    expect(looksLikeBareFileReference('useState')).toBe(false);
    expect(looksLikeBareFileReference('npm run build')).toBe(false);
  });
});

describe('classifyMarkdownLinkTarget', () => {
  it('does not decode each fragment suffix while classifying a link', () => {
    const decode = vi.spyOn(globalThis, 'decodeURIComponent');
    try {
      classifyMarkdownLinkTarget('a.md#'.repeat(12) + 'intro');
      expect(decode.mock.calls.length).toBeLessThan(3);
    } finally {
      decode.mockRestore();
    }
  });

  it('limits candidate count and total generated path length', () => {
    const countLimited = [...markdownDocumentFallbacks('a.md#'.repeat(514) + 'intro')];
    expect(countLimited).toHaveLength(512);
    const budgetLimited = [...markdownDocumentFallbacks('x'.repeat(4096) + 'a.md#'.repeat(512) + 'intro')];
    expect(budgetLimited.length).toBeLessThan(512);
    expect(budgetLimited.reduce((total, candidate) => total + candidate.href.length, 0)).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it.each(['docs/guide.md#intro', 'docs%2Fguide.md#intro', 'docs%5Cguide.md#intro'])(
    'does not match a directory-qualified fallback to an unrelated attachment: %s', (href) => {
      const files = [{ name: 'guide.md', path: '/repo/archive/guide.md' }];
      expect(classifyMarkdownLinkTarget(href, files)).toMatchObject({ kind: 'local-candidate', documentFallbacks: { files } });
      expect([...markdownDocumentFallbacks(href, files)]).toMatchObject([{ knownPath: null }]);
    },
  );

  it('retains unique bare-name attachment matching and rejects ambiguity', () => {
    const attachment = { name: 'guide.md', path: '/repo/archive/guide.md' };
    expect([...markdownDocumentFallbacks('guide.md#intro', [attachment])])
      .toMatchObject([{ knownPath: attachment.path }]);
    expect([...markdownDocumentFallbacks('guide.md#intro', [attachment, { name: 'guide.md', path: '/repo/other/guide.md' }])])
      .toMatchObject([{ knownPath: null }]);
  });

  it('offers a document fallback only for an explicit Markdown fragment', () => {
    expect(classifyMarkdownLinkTarget('file:///work/guide%23v2.MD#标题')).toMatchObject({
      kind: 'local-candidate',
      href: 'file:///work/guide%23v2.MD#标题',
      documentFallbacks: {},
    });
    expect([...markdownDocumentFallbacks('file:///work/guide%23v2.MD#标题')]).toMatchObject([
      { href: 'file:///work/guide%23v2.MD', knownPath: null },
    ]);
    for (const href of [
      '#标题', 'https://example.org/guide.md#intro', 'docs/guide.pdf#intro', 'docs/guide#v2.md',
      'docs/guide.md%23draft', 'xdt-file:///work/guide.md%23draft', 'docs/guide.md#L12C3',
    ]) {
      expect(classifyMarkdownLinkTarget(href), href).not.toHaveProperty('documentFallbacks');
    }
    expect(classifyMarkdownLinkTarget('docs/guide.md#intro', [], false)).not.toHaveProperty('documentFallbacks');
    expect(classifyInlineCodeTarget('docs/guide.md#intro')).not.toHaveProperty('documentFallbacks');
  });

  it('opens explicit links with #L anchors at the start line, but not decoded xdt-file names', () => {
    expect(classifyMarkdownLinkTarget('/repo/SKILL.md#L25-L36')).toMatchObject({
      kind: 'local-candidate',
      href: '/repo/SKILL.md',
      line: 25,
    });
    const managed = classifyMarkdownLinkTarget('xdt-file:///repo/a.md%23L3');
    expect(managed).toMatchObject({ href: '/repo/a.md#L3' });
    expect(managed).not.toHaveProperty('line');
  });

  it('keeps supported external links clickable', () => {
    expect(classifyMarkdownLinkTarget('https://example.com/docs')).toEqual({
      kind: 'external',
      href: 'https://example.com/docs',
    });
  });

  it('keeps anchors and xdt audio as first-class targets', () => {
    expect(classifyMarkdownLinkTarget('#section')).toEqual({
      kind: 'anchor',
      id: 'section',
      href: '#section',
    });
    expect(classifyMarkdownLinkTarget('#%E9%93%BE%E6%8E%A5%E6%B5%8B%E8%AF%95%E6%A0%87%E9%A2%98')).toEqual({
      kind: 'anchor',
      id: '链接测试标题',
      href: '#%E9%93%BE%E6%8E%A5%E6%B5%8B%E8%AF%95%E6%A0%87%E9%A2%98',
    });
    expect(classifyMarkdownLinkTarget('xdt-audio://local/?path=%2Ftmp%2Fa.mp3')).toEqual({
      kind: 'audio',
      href: 'xdt-audio://local/?path=%2Ftmp%2Fa.mp3',
    });
  });

  it('routes xdt HTML files through file resolution, preserving encoded path characters', () => {
    for (const [url, filePath] of [
      ['xdt-file:///Users/cindy/preview/index.html', '/Users/cindy/preview/index.html'],
      ['xdt-file://open?path=%2Ftmp%2Fa%2520b.html', '/tmp/a%20b.html'],
      ['xdt-file:///C:/preview/index.html', 'C:/preview/index.html'],
    ]) {
      expect(classifyMarkdownLinkTarget(url)).toMatchObject({
        kind: 'local-candidate',
        href: filePath,
        localKind: 'text',
      });
    }
  });

  it('preserves triple-slash paths without relying on the host custom-scheme URL parser', () => {
    const parser = vi.spyOn(globalThis, 'URL').mockImplementation(() => {
      throw new Error('Host URL parser must not reinterpret an explicit file path');
    });
    try {
      expect(classifyMarkdownLinkTarget('xdt-file:///Users/test/a%20b.html')).toMatchObject({
        kind: 'local-candidate', href: '/Users/test/a b.html',
      });
      expect(parser).not.toHaveBeenCalled();
    } finally {
      parser.mockRestore();
    }
  });

  it('routes xdt image/file URLs as direct image preview targets', () => {
    expect(classifyMarkdownLinkTarget('xdt-image://sess/a.png')).toEqual({
      kind: 'local-image-url',
      href: 'xdt-image://sess/a.png',
    });
    expect(classifyMarkdownLinkTarget('xdt-file://local/?path=%2Ftmp%2Fa.png')).toEqual({
      kind: 'local-image-url',
      href: 'xdt-file://local/?path=%2Ftmp%2Fa.png',
    });
    expect(classifyMarkdownLinkTarget('xdt-file:///D:/tmp/a%20b.png')).toEqual({
      kind: 'local-image-url',
      href: `xdt-file://local/?path=${encodeURIComponent('D:/tmp/a b.png')}`,
    });
  });

  it('turns explicit local links into pending local candidates until fs resolution proves them', () => {
    expect(classifyMarkdownLinkTarget('apps/desktop/src/renderer/components/chat/MarkdownRenderer.tsx')).toEqual({
      kind: 'local-candidate',
      href: 'apps/desktop/src/renderer/components/chat/MarkdownRenderer.tsx',
      originalHref: 'apps/desktop/src/renderer/components/chat/MarkdownRenderer.tsx',
      localKind: 'text',
    });
    expect(classifyMarkdownLinkTarget('D:/AI/xdt-maker/apps/desktop/src/renderer/components/chat/MarkdownRenderer.tsx:832')).toEqual({
      kind: 'local-candidate',
      href: 'D:/AI/xdt-maker/apps/desktop/src/renderer/components/chat/MarkdownRenderer.tsx',
      originalHref: 'D:/AI/xdt-maker/apps/desktop/src/renderer/components/chat/MarkdownRenderer.tsx:832',
      localKind: 'text',
      line: 832,
    });
    expect(classifyMarkdownLinkTarget('C:\\repo\\apps\\desktop\\src\\App.tsx:12')).toEqual({
      kind: 'local-candidate',
      href: 'C:\\repo\\apps\\desktop\\src\\App.tsx',
      originalHref: 'C:\\repo\\apps\\desktop\\src\\App.tsx:12',
      localKind: 'text',
      line: 12,
    });
    expect(classifyMarkdownLinkTarget('file:///C:/repo/apps/desktop/src/App.tsx:12')).toEqual({
      kind: 'local-candidate',
      href: 'file:///C:/repo/apps/desktop/src/App.tsx',
      originalHref: 'file:///C:/repo/apps/desktop/src/App.tsx:12',
      localKind: 'text',
      line: 12,
    });
    expect(classifyMarkdownLinkTarget('apps/server/src/services/skills.ts:316-320')).toEqual({
      kind: 'local-candidate',
      href: 'apps/server/src/services/skills.ts',
      originalHref: 'apps/server/src/services/skills.ts:316-320',
      localKind: 'text',
      line: 316,
    });
  });

  it('keeps bare filenames as resolvable code references instead of unsafe external links', () => {
    expect(classifyMarkdownLinkTarget('MarkdownRenderer.tsx')).toEqual({
      kind: 'local-candidate',
      href: 'MarkdownRenderer.tsx',
      originalHref: 'MarkdownRenderer.tsx',
      localKind: 'text',
    });
  });

  it("classifies 3D model files as localKind 'model' (link + inline code)", () => {
    expect(classifyMarkdownLinkTarget('~/Downloads/character.fbx')).toEqual({
      kind: 'local-candidate',
      href: '~/Downloads/character.fbx',
      originalHref: '~/Downloads/character.fbx',
      localKind: 'model',
    });
    expect(classifyMarkdownLinkTarget('assets/scene.gltf')).toEqual({
      kind: 'local-candidate',
      href: 'assets/scene.gltf',
      originalHref: 'assets/scene.gltf',
      localKind: 'model',
    });
    expect(classifyInlineCodeTarget('/abs/models/char.glb')).toEqual({
      kind: 'local-candidate',
      href: '/abs/models/char.glb',
      originalHref: '/abs/models/char.glb',
      localKind: 'model',
    });
  });

  it.each(['docs/guide.md', 'docs/guide.md#L1', 'docs%2Fguide.md'])(
    'defers the same-name attachment for relative path %s', (href) => {
      expect(classifyMarkdownLinkTarget(href, [
        { name: 'guide.md', path: '/uploads/guide.md' },
      ])).toMatchObject({ kind: 'local-candidate', attachmentFallback: '/uploads/guide.md' });
    },
  );

  it('resolves uploaded local file refs synchronously when the basename is unique', () => {
    expect(classifyMarkdownLinkTarget('Report.DOCX', [
      { name: 'Report.DOCX', path: 'C:\\Users\\me\\Downloads\\Report.DOCX' },
    ])).toEqual({
      kind: 'resolved-local',
      href: 'Report.DOCX',
      absPath: 'C:\\Users\\me\\Downloads\\Report.DOCX',
      localKind: 'text',
    });
  });

  it.each(['guide.md#api/cli', 'guide.md#api%2Fcli', 'guide.md#api%5Ccli'])(
    'keeps the attachment for a bare filename with a slash in its fragment %s', (href) => {
      const files = [{ name: 'guide.md', path: '/uploads/guide.md' }];
      expect(classifyMarkdownLinkTarget(href, files)).toMatchObject({ kind: 'local-candidate', documentFallbacks: { files } });
      expect([...markdownDocumentFallbacks(href, files)]).toMatchObject([{ knownPath: '/uploads/guide.md' }]);
    },
  );

  it.each(['report#final.pdf', 'a%20b.pdf', '报告 1.pdf'])(
    'resolves the encoded link to literal attachment %s outside the workspace', (name) => {
      const path = `/uploads/${name}`;
      expect(classifyMarkdownLinkTarget(encodeURIComponent(name), [{ name, path }]))
        .toMatchObject({ kind: 'resolved-local', absPath: path });
    },
  );

  it('does not choose between duplicate literal attachment names', () => {
    expect(classifyMarkdownLinkTarget('report%23final.pdf', [
      { name: 'report#final.pdf', path: '/one/report#final.pdf' },
      { name: 'report#final.pdf', path: '/two/report#final.pdf' },
    ])).toMatchObject({ kind: 'local-candidate' });
  });

  it.each([
    'C:\\project\\report.pdf', 'C:/project/report.pdf', '/project/report.pdf',
    'file:///C:/project/report.pdf', 'file:///project/report.pdf',
    '\\\\server\\share\\report.pdf', '~/project/report.pdf',
    '%2Fproject%2Freport.pdf',
  ])('keeps explicit destination %s instead of a same-name attachment', (href) => {
    expect(classifyMarkdownLinkTarget(href, [
      { name: 'report.pdf', path: 'C:\\uploads\\report.pdf' },
    ])).toMatchObject({ kind: 'local-candidate', href });
  });

  it('keeps an encoded explicit path beside a same-name literal attachment', () => {
    const href = 'file:///C:/project/a%2520b.pdf';
    expect(classifyMarkdownLinkTarget(href, [
      { name: 'a%20b.pdf', path: 'C:\\uploads\\a%20b.pdf' },
    ])).toMatchObject({ kind: 'local-candidate', href });
  });

  it('does not render unsupported schemes or directories as clickable links', () => {
    expect(classifyMarkdownLinkTarget('mailto:me@example.com')).toEqual({
      kind: 'plain-text',
      href: 'mailto:me@example.com',
      reason: 'unsupported-scheme',
    });
    expect(classifyMarkdownLinkTarget('src/components/')).toEqual({
      kind: 'local-candidate',
      href: 'src/components',
      originalHref: 'src/components/',
      localKind: 'text',
    });
    expect(classifyMarkdownLinkTarget('ftp://example.com/a.ts')).toEqual({
      kind: 'plain-text',
      href: 'ftp://example.com/a.ts',
      reason: 'unsupported-scheme',
    });
  });

  it('keeps non-target markdown hrefs as plain text', () => {
    expect(classifyMarkdownLinkTarget('hello')).toEqual({
      kind: 'plain-text',
      href: 'hello',
      reason: 'not-a-target',
    });
  });

  it('strips sandbox: prefixes into local path candidates', () => {
    expect(classifyMarkdownLinkTarget('sandbox:/C:/Users/u/Desktop/亚马逊多产品 成本统计.xlsx')).toEqual({
      kind: 'local-candidate',
      href: 'C:/Users/u/Desktop/亚马逊多产品 成本统计.xlsx',
      originalHref: 'C:/Users/u/Desktop/亚马逊多产品 成本统计.xlsx',
      localKind: 'text',
    });
    expect(classifyMarkdownLinkTarget('sandbox:///C:/tmp/a.md')).toMatchObject({
      kind: 'local-candidate',
      href: 'C:/tmp/a.md',
    });
    expect(classifyMarkdownLinkTarget('sandbox:/C:\\repo\\报告.xlsx')).toMatchObject({
      kind: 'local-candidate',
      href: 'C:\\repo\\报告.xlsx',
    });
    expect(classifyMarkdownLinkTarget('sandbox:/mnt/data/output.csv')).toMatchObject({
      kind: 'local-candidate',
      href: '/mnt/data/output.csv',
      localKind: 'text',
    });
    expect(classifyMarkdownLinkTarget('sandbox:/C:/repo/src/App.tsx:42')).toMatchObject({
      kind: 'local-candidate',
      href: 'C:/repo/src/App.tsx',
      line: 42,
    });
  });

  it('keeps non-absolute sandbox: forms and other schemes as plain text', () => {
    expect(classifyMarkdownLinkTarget('sandbox:foo/bar.txt')).toEqual({
      kind: 'plain-text',
      href: 'sandbox:foo/bar.txt',
      reason: 'unsupported-scheme',
    });
    expect(classifyMarkdownLinkTarget('sandboxy:/C:/tmp/a.md')).toMatchObject({
      kind: 'plain-text',
      reason: 'unsupported-scheme',
    });
    expect(classifyMarkdownLinkTarget('https://example.com/sandbox:/C:/a.md')).toMatchObject({
      kind: 'external',
    });
  });
});

describe('classifyInlineCodeTarget', () => {
  it('promotes path-shaped inline code to local candidates', () => {
    expect(classifyInlineCodeTarget('src/App.tsx')).toEqual({
      kind: 'local-candidate',
      href: 'src/App.tsx',
      originalHref: 'src/App.tsx',
      localKind: 'text',
    });
    expect(classifyInlineCodeTarget('src/App.tsx:18')).toEqual({
      kind: 'local-candidate',
      href: 'src/App.tsx',
      originalHref: 'src/App.tsx:18',
      localKind: 'text',
      line: 18,
    });
    expect(classifyInlineCodeTarget('C:\\repo\\src\\App.tsx:18')).toEqual({
      kind: 'local-candidate',
      href: 'C:\\repo\\src\\App.tsx',
      originalHref: 'C:\\repo\\src\\App.tsx:18',
      localKind: 'text',
      line: 18,
    });
    expect(classifyInlineCodeTarget('file:///C:/repo/src/App.tsx')).toEqual({
      kind: 'local-candidate',
      href: 'file:///C:/repo/src/App.tsx',
      originalHref: 'file:///C:/repo/src/App.tsx',
      localKind: 'text',
    });
    expect(classifyInlineCodeTarget('apps/server/src/services/skills.ts:316-320')).toEqual({
      kind: 'local-candidate',
      href: 'apps/server/src/services/skills.ts',
      originalHref: 'apps/server/src/services/skills.ts:316-320',
      localKind: 'text',
      line: 316,
    });
  });

  it('keeps ordinary inline code as non-target code', () => {
    expect(classifyInlineCodeTarget('useState')).toBeNull();
    expect(classifyInlineCodeTarget('npm run build')).toBeNull();
    expect(classifyInlineCodeTarget('https://example.com/a.ts')).toBeNull();
  });
});

describe('decideRemoteLit(远程会话点亮的唯一判据)', () => {
  const lit = (v: Parameters<typeof decideRemoteLit>[0], href = 'src/App.tsx', orig?: string) =>
    decideRemoteLit(v, href, orig);

  it('每个 verdict 都有返回值 —— 没有「什么都不做」这个分支', () => {
    for (const v of ['file', 'directory', 'nonfile', 'unknown', undefined] as const) {
      expect(lit(v), String(v)).toHaveProperty('lit');
    }
  });

  it('file / directory → 点亮并带对应 kind', () => {
    expect(lit('file')).toEqual({ lit: true, kind: 'file' });
    expect(lit('directory')).toEqual({ lit: true, kind: 'directory' });
  });

  it('nonfile / 尚未验证 → 纯文本', () => {
    expect(lit('nonfile')).toEqual({ lit: false });
    expect(lit(undefined)).toEqual({ lit: false });
  });

  it('only uses an attachment fallback when the remote path is missing', () => {
    expect(decideRemoteLit('nonfile', 'docs/guide.md', undefined, undefined, true))
      .toEqual({ lit: true, kind: 'file', useAttachment: true });
    expect(decideRemoteLit('forbidden', 'docs/guide.md', undefined, undefined, true))
      .toEqual({ lit: false });
  });

  it('unknown 按形状分档(§14.5 规则 5)', () => {
    expect(lit('unknown', 'src/App.tsx')).toEqual({ lit: true, kind: 'file' });
    expect(lit('unknown', '/etc/hosts')).toEqual({ lit: true, kind: 'file' });
    expect(lit('unknown', 'src/components')).toEqual({ lit: false });
    expect(lit('unknown', 'array.map')).toEqual({ lit: false });
    expect(lit('unknown', 'src/components', 'src/components/')).toEqual({ lit: true, kind: 'directory' });
    expect(lit('directory', 'src/components', 'src/components/')).toEqual({ lit: true, kind: 'directory' });
  });

  it('交错序列:先按 unknown 乐观点亮,重验确认 nonfile 后必须退回纯文本', () => {
    const first = lit('unknown', 'src/App.tsx');
    expect(first).toEqual({ lit: true, kind: 'file' });
    const second = lit('nonfile', 'src/App.tsx');
    expect(second, '确认不存在后仍然点亮 —— 有下划线却点不开').toEqual({ lit: false });
  });

  it('反向交错:unknown 时未点亮的歧义路径,拿到 file 后要点亮', () => {
    expect(lit('unknown', 'src/components')).toEqual({ lit: false });
    expect(lit('file', 'src/components')).toEqual({ lit: true, kind: 'file' });
  });
});

describe('isAmbiguousPathShape(远程会话 unknown 的乐观点亮门槛)', () => {
  it('形状明确是路径 → 不歧义(断链仍可乐观点亮)', () => {
    for (const p of ['/Users/me/a.png', 'C:\\proj\\a.ts', 'src/App.tsx', './docs/readme.md']) {
      expect(isAmbiguousPathShape(p), p).toBe(false);
    }
  });

  it('绝对路径不歧义,**且不要求扩展名**(不靠 looksLikeFilePath 顺带判)', () => {
    for (const p of [
      'file:///Users/me/a.md', 'file:///Users/me/no-ext',
      '/etc/hosts', '/usr/bin/node', '/Users/dash/Code/Cindy',
      'C:\\Windows\\System32',
    ]) {
      expect(isAmbiguousPathShape(p), p).toBe(false);
    }
    expect(isAmbiguousPathShape('/etc/hosts', '/etc/hosts:12')).toBe(false);
  });

  it('已知取舍:以 `/` 开头的正则字面量跟着进非歧义档', () => {
    expect(isAmbiguousPathShape('/\\d+/g')).toBe(false);
  });

  it('无分隔符裸名 → 歧义(与属性访问同形)', () => {
    for (const p of ['package.json', 'array.map', 'console.log', 'Date.now', '1.2']) {
      expect(isAmbiguousPathShape(p), p).toBe(true);
    }
  });

  it('有分隔符但无扩展名 → 歧义(src/components 与 and/or 词法同形)', () => {
    for (const p of ['src/components', 'and/or', 'n/a', 'read/write', 'text/plain']) {
      expect(isAmbiguousPathShape(p), p).toBe(true);
    }
  });

  it('尾斜杠目录 → 不歧义,且必须回看 originalHref(classify* 已剥掉尾杠)', () => {
    expect(isAmbiguousPathShape('src/components'), '只看 href 时仍是歧义').toBe(true);
    expect(isAmbiguousPathShape('src/components', 'src/components/'), '回看 originalHref 后不歧义').toBe(false);
    expect(isAmbiguousPathShape('docs', 'docs/')).toBe(false);
    expect(isAmbiguousPathShape('C:\\proj', 'C:\\proj\\')).toBe(false);
    expect(isAmbiguousPathShape('array.map', 'array.map')).toBe(true);
  });

  it('尾斜杠目录候选的 originalHref 真的保留了尾杠(与上一条形成端到端)', () => {
    const t = classifyInlineCodeTarget('src/components/');
    expect(t?.kind).toBe('local-candidate');
    const c = t as Extract<typeof t, { kind: 'local-candidate' }>;
    expect(c.href, 'href 已剥尾杠').toBe('src/components');
    expect(c.originalHref, 'originalHref 保留尾杠').toBe('src/components/');
    expect(isAmbiguousPathShape(c.href, c.originalHref)).toBe(false);
  });
});
