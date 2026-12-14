import '../themes/colors';

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import fc from 'fast-check';
import { formatBytes } from '../components/chat/formatBytes';
import { formatBytes as formatWorkdirFileBytes } from '../features/cc-agent/workdir-browse/lib/fileMeta';
import { detectRenderable, buildFence, isTextPreviewSupported, EXT_TO_LANG } from '../lib/textPreview';
import { languageFromPath } from '../features/right-sidebar/plugins/review/DiffViewer/highlight';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import {
  hasCodeMirrorLanguage,
  loadCodeMirrorLanguage,
} from '../components/markdown/codemirrorLanguages';
import { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';

const sourcePath = resolve(__dirname, '..', 'components', 'chat', 'TextLightbox.tsx');
const source = readFileSync(sourcePath, 'utf8');
const colorsPath = resolve(__dirname, '..', 'themes', 'colors.ts');
const colorsSource = readFileSync(colorsPath, 'utf8');
const localePath = resolve(__dirname, '..', 'i18n', 'locales', 'zh-CN', 'common.json');
const locale = JSON.parse(readFileSync(localePath, 'utf8')) as {
  chat: {
    textLightbox: {
      loading: string;
      oversizeTitle: string;
      oversizeBody: string;
      openInSystem: string;
      closeHint: string;
    };
  };
};

describe('TextLightbox — F6 close behaviour', () => {
  it('Esc key calls handleClose', () => {
    expect(source).toMatch(/e\.key\s*===\s*'Escape'/);
    expect(source).toMatch(/handleClose\(\)/);
  });

  it('handleClose guards against double-fire via isClosingRef', () => {
    expect(source).toContain('isClosingRef.current');
    expect(source).toMatch(/if\s*\(isClosingRef\.current\)\s*return;/);
  });
});

describe('TextLightbox — F3 overlay style', () => {
  it('floats the document over the shared preview scrim instead of filling the window', () => {
    expect(source).toContain('<PreviewScrim onClose={handleClose} zIndex={0} />');
    expect(source).toContain('style={{ ...PREVIEW_PANEL_STYLE, zIndex: 1 }}');
    expect(source).not.toContain("width: '100vw'");
  });
});

describe('TextLightbox — F4 toolbar wiring', () => {
  it('clicking the filename copies the FULL file path to clipboard', () => {
    expect(source).toMatch(/copyPath/);
    expect(source).toMatch(/navigator\.clipboard\.writeText\(filePath\)/);
  });

  it('Copy button writes file CONTENT, not the path', () => {
    expect(source).toMatch(/copyContent/);
    expect(source).toMatch(/navigator\.clipboard\.writeText\(loadState\.content\)/);
  });

  it('Open in System routes through window.electronAPI.openPath', () => {
    expect(source).toMatch(/window\.electronAPI\.openPath\(target\)/);
    expect(source).toMatch(/remoteOrigin \? remoteCopy\?\.cachePath : filePath/);
  });

  it('Copy button is disabled until file content is loaded', () => {
    expect(source).toMatch(/disabled=\{loadState\.phase\s*!==\s*'ready'\}/);
  });

  it('Toolbar no longer renders the ExternalLink button (2026-04-19 polish)', () => {
    const openInSystemMatches = source.match(/onClick=\{openInSystem\}/g) ?? [];
    expect(openInSystemMatches.length).toBe(1);
  });
});

describe('TextLightbox — F5 Oversize body', () => {
  it('uses TriangleAlert as the Oversize icon (lucide new naming)', () => {
    expect(source).toMatch(/import\s+\{[^}]*TriangleAlert[^}]*\}\s+from\s+'lucide-react'/);
  });

  it('uses i18n copy with dynamic file size and the preview cap', () => {
    expect(source).toContain("t('chat.textLightbox.oversizeTitle')");
    expect(source.replace(/\s+/g, "")).toContain("t('chat.textLightbox.oversizeBody',{size:oversizeSizeText,limit:oversizeLimitMb");
    expect(source).not.toMatch(
      /This file is \{oversizeSizeText\}, exceeding the \{oversizeLimitMb\} MB preview limit/,
    );
    expect(locale.chat.textLightbox.oversizeTitle).toBe('文件过大，无法预览');
    expect(locale.chat.textLightbox.oversizeBody).toBe(
      '该文件大小为 {{size}}，超过 {{limit}}MB 预览上限。请使用系统默认应用打开。',
    );
  });

  it('exposes a 10 MB OVERSIZE_LIMIT constant (decision: lower from 30 → 10)', () => {
    expect(source).toMatch(/OVERSIZE_LIMIT_MB\s*=\s*10/);
    expect(source).toMatch(/OVERSIZE_LIMIT\s*=\s*OVERSIZE_LIMIT_MB\s*\*\s*1024\s*\*\s*1024/);
  });

  it('reads the IPC limitMb field instead of hard-coding the cap', () => {
    expect(source).toMatch(/limitMb:\s*res\.limitMb\s*\?\?\s*OVERSIZE_LIMIT_MB/);
  });

  it('Oversize CTA opens the file via openPath (not openExternal)', () => {
    const matches = source.match(/onClick=\{openInSystem\}/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it('Oversize CTA delegates themed paint and interaction to the shared Button', () => {
    expect(source).toContain("import { Button } from '@/components/ui/button'");
    expect(source).toMatch(/<Button\s+variant="cta"[\s\S]*?onClick=\{openInSystem\}/);
    expect(source).not.toMatch(/bg-\[#000000\]/);
    expect(source).not.toMatch(/hover:bg-\[#262626\]/);
  });
});

describe('TextLightbox — Loading state', () => {
  it('renders the shared Spinner while loading', () => {
    expect(source).toMatch(/import\s+\{[^}]*Spinner[^}]*\}\s+from\s+'@\/components\/ui\/spinner'/);
    expect(source).toMatch(/<Spinner[\s\S]*size=\{32\}/);
  });

  it('uses i18n loading copy', () => {
    expect(source).toContain("t('chat.textLightbox.loading')");
    expect(source).not.toContain('Loading file...');
    expect(source).not.toContain('正在读取');
    expect(locale.chat.textLightbox.loading).toBe('正在加载文件…');
  });

  it('renders an em-dash placeholder in the toolbar size slot during loading', () => {
    expect(source).toMatch(/loadState\.phase\s*===\s*'loading'\s*\?\s*'—'/);
  });
});

describe('TextLightbox — CodeMirror source preview', () => {
  it('delegates text/code preview to PlaintextEditor instead of direct worker highlight', () => {
    expect(source).toMatch(/PlaintextEditor[\s\S]*PlaintextEditorHandle/);
    expect(source).not.toMatch(/new\s+Worker\(/);
    expect(source).not.toContain('HIGHLIGHT_WORKER_TIMEOUT_MS');
  });
});

describe('TextLightbox — scroll lock parity', () => {
  it('targets [data-scroll-container] (same selector as ImageLightbox)', () => {
    expect(source).toMatch(/\[data-scroll-container\]/);
    expect(source).toMatch(/overflowY\s*=\s*'hidden'/);
  });
});


describe('TextLightbox — source view host guard', () => {
  it('routes every rendered-to-source transition through the annotation host guard', () => {
    expect(source).toContain('const leaveMarkdownView = useCallback(');
    expect(source).toContain('focusAnnotationPreviewForHost(filePath)');
    expect(source.match(/setShowSource\(true\)/g)?.length).toBe(2);
    expect(source.match(/leaveMarkdownView\(/g)?.length).toBe(3);
    expect(source).toContain('<PreviewHostScope.Provider value={filePath}>');
  });
});

describe('TextLightbox — standalone Mermaid annotation host', () => {
  it('gives the fullscreen diagram branch the same host id and teardown guard', () => {
    expect(detectRenderable('/x/diagram.mmd')).toEqual({ kind: 'text' });
    expect(source).toContain('const textHostGuardActive =');
    expect(source).toContain(
      "renderable.kind === 'markdown' || /\\.(mmd|mermaid)$/i.test(filePath)",
    );
    expect(
      source.match(/textHostGuardActive && focusAnnotationPreviewForHost\(filePath\)/g)?.length,
    ).toBe(2);
    expect(source).toMatch(
      /<PreviewHostScope\.Provider value=\{filePath\}>\s*<MarkdownMermaidBlock/,
    );
  });
});

describe('TextLightbox — formatBytes', () => {
  it('formats sub-KB as bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(73)).toBe('73 B');
    expect(formatBytes(1023)).toBe('1023 B');
  });

  it('formats KB with one decimal under 10, integer above', () => {
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(15 * 1024)).toBe('15 KB');
  });

  it('formats MB with one decimal (matches spec example "23.4 MB")', () => {
    expect(formatBytes(Math.round(23.4 * 1024 * 1024))).toBe('23.4 MB');
    expect(formatBytes(3.4 * 1024 * 1024)).toBe('3.4 MB');
  });

  it('handles negative / NaN gracefully', () => {
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });

  const boundaryBytes = fc.oneof(
    fc.integer({ min: 0, max: 2 ** 42 }),
    fc
      .tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 1023 }), fc.integer({ min: 0, max: 600 }))
      .map(([power, multiple, below]) => Math.max(0, multiple * 1024 ** power - below)),
  );
  const UNIT_SCALE: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };

  it.each([
    { name: 'chat formatBytes', format: formatBytes },
    { name: 'workdir fileMeta.formatBytes', format: formatWorkdirFileBytes },
  ])('property: $name never shows 1024 of a unit, stays within 5%, and never decreases', ({ format }) => {
    fc.assert(
      fc.property(boundaryBytes, boundaryBytes, (a, b) => {
        const [small, large] = a <= b ? [a, b] : [b, a];
        const read = (bytes: number) => {
          const match = /^(\d+(?:\.\d+)?) (B|KB|MB|GB)$/.exec(format(bytes));
          expect(match, format(bytes)).not.toBeNull();
          const [, value, unit] = match!;
          if (unit !== 'GB') expect(Number(value), format(bytes)).toBeLessThan(1024);
          return Number(value) * UNIT_SCALE[unit];
        };
        const shown = read(small);
        expect(Math.abs(shown - small)).toBeLessThanOrEqual(Math.max(0.5, small * 0.05));
        expect(read(large)).toBeGreaterThanOrEqual(shown);
      }),
      { seed: 0x8b01, numRuns: 400 },
    );
  });
});

describe('TextLightbox — detectRenderable', () => {
  it.each([
    ['App.csproj', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.fsproj', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.vbproj', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.props', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.targets', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.slnx', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.resx', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.nuspec', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.config', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.settings', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.manifest', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.runsettings', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.pubxml', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.filters', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.ruleset', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.dotsettings', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.testsettings', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.rdl', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.rdlc', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.resw', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.xaml', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.axaml', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.plist', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.ps1xml', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.csproj.user', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.fsproj.user', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['App.vbproj.user', 'xml', '<Project Sdk="Microsoft.NET.Sdk" />'],
    ['.editorconfig', 'ini', 'root = true'],
    ['.globalconfig', 'ini', 'is_global = true'],
    ['team.globalconfig', 'ini', 'is_global = true'],
    ['Solution.slnf', 'json', '{"solution": {"path": "App.sln"}}'],
    ['schema.avsc', 'json', '{"type": "record"}'],
    ...['csx', 'cake', 'linq'].map(ext => [`script.${ext}`, 'csharp', 'public class Item {}']),
    ...['fs', 'fsi', 'fsx'].map(ext => [`script.${ext}`, 'fsharp', 'let answer = 42']),
    ['Module.vb', 'vbnet', 'Public Class Item\nEnd Class'],
    ...['psm1', 'psd1'].map(ext => [`Module.${ext}`, 'powershell', '$value = "hello"']),
    ['schema.psql', 'sql', 'SELECT * FROM items'],
    ...['graphql', 'gql', 'graphqls'].map(ext => [`schema.${ext}`, 'graphql', 'type Query { name: String }']),
    ...['http', 'rest'].map(ext => [`request.${ext}`, 'http', 'GET /items HTTP/1.1']),
    ['Index.vbhtml', 'xml', '<h1 class="title">Title</h1>'],
  ])('recognizes and produces syntax tokens for %s', async (path, lang, doc) => {
    expect(isTextPreviewSupported(path)).toBe(true);
    expect(detectRenderable(path)).toEqual({ kind: 'code', lang });
    expect(languageFromPath(path)).toBe(lang);
    const extension = await loadCodeMirrorLanguage(lang);
    expect(extension).not.toBeNull();
    const state = EditorState.create({ doc, extensions: extension ? [extension] : [] });
    const tokens: string[] = [];
    highlightTree(syntaxTree(state), classHighlighter, (_from, _to, classes) => tokens.push(classes));
    expect(tokens.length).toBeGreaterThan(0);
  });

  it('keeps every advertised language connected to an editor parser or an explicit fallback', () => {
    const unparsed = Object.values(EXT_TO_LANG).filter(lang => !hasCodeMirrorLanguage(lang));
    expect([...new Set(unparsed)].sort()).toEqual(['makefile', 'plaintext']);
  });

  it.each(['App.sln', 'build.cmd', 'infra.bicep', 'schema.fbs', 'schema.thrift', 'schema.capnp', 'main.tf'])(
    'keeps %s readable with code chrome without guessing its grammar',
    path => {
      expect(isTextPreviewSupported(path)).toBe(true);
      expect(detectRenderable(path)).toEqual({ kind: 'code', lang: 'plaintext' });
    },
  );

  it.each(['ErrorPage.razor', 'Index.CSHTML'])('highlights Razor markup in %s', async (path) => {
    expect(isTextPreviewSupported(path)).toBe(true);
    const renderable = detectRenderable(path);
    expect(renderable.kind).toBe('code');
    if (renderable.kind !== 'code') throw new Error('Expected code preview');
    const language = await loadCodeMirrorLanguage(renderable.lang);
    expect(language).not.toBeNull();
    const state = EditorState.create({
      doc: '@page "/error"\n<PageTitle class="title">Error</PageTitle>',
      extensions: language ? [language] : [],
    });
    expect(syntaxTree(state).toString()).toContain('TagName');
    expect(syntaxTree(state).toString()).toContain('AttributeValue');
  });

  it('routes Markdown extensions to the rich-text renderer', () => {
    expect(detectRenderable('/x/README.md')).toEqual({ kind: 'markdown' });
    expect(detectRenderable('a/b/notes.MARKDOWN')).toEqual({ kind: 'markdown' });
    expect(detectRenderable('post.mdx')).toEqual({ kind: 'markdown' });
  });

  it('routes common code extensions to highlighted code with the right hljs alias', () => {
    expect(detectRenderable('Contract.SOL')).toEqual({ kind: 'code', lang: 'solidity' });
    expect(detectRenderable('config.json')).toEqual({ kind: 'code', lang: 'json' });
    expect(detectRenderable('app.tsx')).toEqual({ kind: 'code', lang: 'typescript' });
    expect(detectRenderable('script.py')).toEqual({ kind: 'code', lang: 'python' });
    expect(detectRenderable('Main.go')).toEqual({ kind: 'code', lang: 'go' });
    expect(detectRenderable('index.html')).toEqual({ kind: 'code', lang: 'xml' });
  });

  it('matches Dockerfile / Makefile by filename (no extension)', () => {
    expect(detectRenderable('repo/Dockerfile')).toEqual({ kind: 'code', lang: 'dockerfile' });
    expect(detectRenderable('Makefile')).toEqual({ kind: 'code', lang: 'makefile' });
  });

  it('falls back to plain text for unknown extensions or no extension', () => {
    expect(detectRenderable('debug.log')).toEqual({ kind: 'text' });
    expect(detectRenderable('data.csv')).toEqual({ kind: 'text' });
    expect(detectRenderable('LICENSE')).toEqual({ kind: 'text' });
    expect(detectRenderable('.gitignore')).toEqual({ kind: 'text' });
  });
});

describe('TextLightbox — fileParentDir POSIX root boundary', () => {
  it('preserves POSIX root semantics when filePath = "/x.md"', () => {
    expect(source).toMatch(
      /const fileParentDir = useMemo\(\(\) => \{[\s\S]*?if\s*\(idx\s*===\s*0\)\s*return\s+filePath\.startsWith\(\s*'\/'\s*\)\s*\?\s*'\/'\s*:\s*filePath\.slice\(0,\s*1\);/,
    );
  });

  it('still falls back to filePath itself when there is no separator', () => {
    expect(source).toMatch(/if\s*\(idx\s*<\s*0\)\s*return\s+filePath;/);
  });
});

describe('TextLightbox — buildFence', () => {
  it('uses a 3-backtick fence for content with no backticks', () => {
    const out = buildFence('const x = 1;', 'typescript');
    expect(out).toBe('```typescript\nconst x = 1;\n```');
  });

  it('lengthens the fence past the longest backtick run inside the source', () => {
    const src = 'before\n```js\nfoo();\n```\nafter';
    const out = buildFence(src, 'markdown');
    expect(out.startsWith('````markdown\n')).toBe(true);
    expect(out.endsWith('\n````')).toBe(true);
    expect(out).toContain(src);
  });

  it('handles a 5-backtick run by emitting a 6-backtick fence', () => {
    const src = '`````';
    const out = buildFence(src, 'json');
    expect(out).toBe('``````json\n`````\n``````');
  });
});
