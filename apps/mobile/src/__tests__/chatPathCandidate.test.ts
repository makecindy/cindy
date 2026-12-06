// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { MarkdownLinkActivationContext } from '@/session/chatFilePathContext';
import { remotePathVerdictKey } from '@/session/remotePathVerdict';

const rendererTree = ts.createSourceFile('renderer.tsx', readFileSync(join(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const pathFunctions = new Set(['useChatPathInteraction', 'ChatPathChipSpan', 'LinkPathChipSpan', 'clickableInlineStyle', 'underlineDecoration']);
const spanTree = ts.createSourceFile('span.tsx', readFileSync(join(process.cwd(), 'src/session/ChatPathChipSpan.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const pathCode = [rendererTree, spanTree].flatMap((tree) => tree.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name && pathFunctions.has(node.name.text)).map((node) => node.getText(tree).replace(/^export /, ''))).join('\n');
const compiledPath = ts.transpileModule(pathCode, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
const flattenStyle = (value: any): any => Array.isArray(value) ? Object.assign({}, ...value.map(flattenStyle)) : value ?? {};
const pathContext = React.createContext<any>(null);
const verdictListeners = new Set<(key: string) => void>();
const verifyPath = vi.fn(async () => undefined);
const pathBindings = {
  React, useContext: React.useContext, useCallback: React.useCallback, useEffect: React.useEffect, useMemo: React.useMemo, useRef: React.useRef,
  useRowStateHook: () => React.useState, ChatFilePathContext: pathContext, MarkdownLinkActivationContext,
  getMobileAuthOwner, isMobileAuthOwnerCurrent,
  resolveChatAbsPath, toWorkdirRel, canOpenChatPathChip, classifyChatPathLinkTarget, chatPathLabelReadsAsFileReference, isUncPathOutsideWorkdir,
  StyleSheet: { flatten: flattenStyle },
  peekRemotePathVerdictForRender: () => 'unknown', peekRemotePathVerdict: () => undefined,
  remotePathVerdictKey,
  subscribeRemotePathVerdictChange: (listener: (key: string) => void) => { verdictListeners.add(listener); return () => verdictListeners.delete(listener); },
  verifyRemotePathCached: verifyPath,
};
const productionPath = new Function(...Object.keys(pathBindings), compiledPath + '\nreturn {ChatPathChipSpan, LinkPathChipSpan, clickableInlineStyle};')(...Object.values(pathBindings));
const pathStyles = { markdownLink: { textDecorationLine: 'underline' }, markdownPathChip: { textDecorationLine: 'underline' }, markdownInlineCode: { fontFamily: 'monospace' }, markdownUnderlineStrike: { textDecorationLine: 'underline line-through' } };

describe('production path spans', () => {
  // #11474: an authored link can be mid-stat during native/WebView turnover.
  it('opens the validated file after its span was replaced within the same message', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    const open = vi.fn();
    let finish!: (value: { kind: 'file' }) => void;
    const statPath = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const context = { deviceId: 'd1', workdir: '/repo', statPath, onOpenPath: open };
    const activation = { active: true, pendingMail: new Set<string>() };
    const SpanText = ({ children, onPress }: any) => React.createElement('span', { onClick: onPress }, children);
    const redraw = (key: string) => act(() => root.render(React.createElement(pathContext.Provider, { value: context },
      React.createElement(MarkdownLinkActivationContext.Provider, { value: activation },
        React.createElement(productionPath.LinkPathChipSpan, { key, url: 'src/a.ts', display: '源文件', bare: false,
          styles: pathStyles, SpanText, baseStyle: {}, streaming: true })))));
    try {
      redraw('native');
      act(() => container.querySelector('span')!.click());
      expect(statPath).toHaveBeenCalledExactlyOnceWith('/repo/src/a.ts');
      redraw('document');
      await act(async () => finish({ kind: 'file' }));
      expect(open).toHaveBeenCalledExactlyOnceWith({ kind: 'file', absPath: '/repo/src/a.ts', relPath: 'src/a.ts' });
    } finally { act(() => root.unmount()); }
  });

  it('adds the clickable signal only when a handler exists and preserves strike-through', () => {
    expect(flattenStyle(productionPath.clickableInlineStyle(pathStyles, undefined, {}))).toEqual({});
    expect(flattenStyle(productionPath.clickableInlineStyle(pathStyles, () => {}, {}))).toEqual({ textDecorationLine: 'underline' });
    expect(flattenStyle(productionPath.clickableInlineStyle(pathStyles, () => {}, { textDecorationLine: 'line-through' }))).toEqual({ textDecorationLine: 'underline line-through' });
  });

  // Bug #1144: cached verdict expiry must retry while the same span stays mounted.
  it('revalidates only its own cache key, preserves label shapes, and stops after unmount', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    verifyPath.mockClear();
    const container = document.createElement('div');
    const root = createRoot(container);
    const open = vi.fn();
    const context = { deviceId: 'd1', sessionId: 'session-a', remoteHostId: 'ssh-a', workdir: '/repo', statPath: vi.fn(), onOpenPath: open };
    const mine = remotePathVerdictKey(context, context.workdir, '/repo/src/a.ts');
    const other = remotePathVerdictKey({ ...context, remoteHostId: 'ssh-b' }, context.workdir, '/repo/src/a.ts');
    const SpanText = ({ children, style, onPress }: any) => React.createElement('span', { onClick: onPress, 'data-style': JSON.stringify(flattenStyle(style)) }, children);
    const render = (bare: boolean, display: string, streaming = false) => React.createElement(pathContext.Provider, { value: context },
      React.createElement(productionPath.LinkPathChipSpan, { url: 'src/a.ts', display, bare, styles: pathStyles, SpanText, baseStyle: {}, streaming }));
    try {
      await act(async () => root.render(render(true, 'src/a.ts')));
      expect(verifyPath).toHaveBeenCalledTimes(1);
      expect(container.firstElementChild?.getAttribute('data-style')).not.toContain('monospace');
      await act(async () => container.querySelector('span')!.click());
      expect(open).toHaveBeenCalledWith({ kind: 'file', absPath: '/repo/src/a.ts', relPath: 'src/a.ts' });
      await act(async () => { for (const listener of verdictListeners) listener(other); });
      expect(verifyPath).toHaveBeenCalledTimes(1);
      await act(async () => { for (const listener of verdictListeners) listener(mine); });
      expect(verifyPath).toHaveBeenCalledTimes(2);
      await act(async () => root.render(render(false, 'a.ts')));
      expect(container.firstElementChild?.getAttribute('data-style')).toContain('monospace');
      await act(async () => root.render(render(false, 'Read the rules')));
      expect(container.firstElementChild?.getAttribute('data-style')).not.toContain('monospace');
      await act(async () => root.render(render(true, 'src/a.ts', true)));
      const calls = verifyPath.mock.calls.length;
      await act(async () => { for (const listener of verdictListeners) listener(mine); });
      expect(verifyPath).toHaveBeenCalledTimes(calls);
    } finally { await act(async () => root.unmount()); }
    expect(verdictListeners.size).toBe(0);
  });

  // 渲染时自动 stat UNC 会让被控 Windows 桌面向消息点名的主机发起 SMB;workdir 自身在共享上时照常验证。
  // 带 `..` 段的路径字面上以 workdir 开头,被控端规范化后却在 workdir 之外,不能按前缀算作 workdir 内。
  it.each([
    ['file://nas/share/x.pdf', 'C:\\proj', 0],
    ['file://nas/share/proj/../secret.svg', '\\\\nas\\share\\proj', 0],
    // #11261 review: file://// keeps forward slashes; the Windows owner still treats these as SMB.
    ['file:////nas/share/x.pdf', 'C:\\proj', 0],
    ['file:///\\nas/share/x.pdf', 'C:\\proj', 0],
    ['//nas\\share/x.pdf', 'C:/proj', 0],
    ['file:////nas/share/proj/../secret.svg', '\\\\nas\\share\\proj', 0],
    ['//NAS/share/proj/x.pdf', '\\\\nas\\share\\proj', 1],
    ['\\\\nas/share/proj/x.pdf', '//nas/share/proj', 1],
    ['//nas/share/proj2/x.pdf', '//nas/share/proj', 0],
    ['//repo/x.pdf', '/repo', 1],
    ['C:\\x\\a.pdf', 'C:\\proj', 1],
    ['src/a.ts', '\\\\srv\\share\\proj', 1],
  ])('auto-verifies link %s in workdir %s %i time(s)', async (url, workdir, calls) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    verifyPath.mockClear();
    const container = document.createElement('div');
    const root = createRoot(container);
    const SpanText = ({ children, onPress }: any) => React.createElement('span', { onClick: onPress }, children);
    const context = { deviceId: 'd1', workdir, statPath: vi.fn(async () => ({ kind: 'file' })), onOpenPath: vi.fn() };
    try {
      await act(async () => root.render(React.createElement(pathContext.Provider, { value: context },
        React.createElement(productionPath.LinkPathChipSpan, { url, display: 'x', styles: pathStyles, SpanText, baseStyle: {} }))));
      expect(verifyPath).toHaveBeenCalledTimes(calls);
      expect(context.statPath).not.toHaveBeenCalled();
      await act(async () => container.querySelector('span')!.click());
      expect(context.statPath).toHaveBeenCalledTimes(1);
      expect(context.onOpenPath).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });
});

import {
  canOpenChatPathChip,
  chatPathLabelReadsAsFileReference,
  classifyChatPathLinkTarget,
  classifyInlineCodePathCandidate,
  dropDotSegments,
  findBareFilePathMatch,
  isAbsolutePathShape,
  isUncPathOutsideWorkdir,
  looksLikeBareFileReference,
  looksLikeFilePath,
  pathDisplayName,
  resolveChatAbsPath,
  splitChatPathLineSuffix,
  toWorkdirRel,
} from '@/session/chatPathCandidate';

describe('remote xdt-file links', () => {
  it.each([
    ['xdt-file:///tmp/site/index.html', '/tmp/site/index.html'],
    ['xdt-file:///tmp/%E4%B8%AD%E6%96%87%20a%23b.html', '/tmp/中文 a#b.html'],
    ['xdt-file:///tmp/a.dart%23L117', '/tmp/a.dart#L117'],
    ['xdt-file:///C:/site/index.html', 'C:/site/index.html'],
    ['xdt-file://open?path=C%3A%5Csite%5Cindex.html', 'C:\\site\\index.html'],
    ['xdt-file://open?path=%2Ftmp%2Fpage.html', '/tmp/page.html'],
  ])('resolves %s to its actual remote path', (url, href) => {
    expect(classifyChatPathLinkTarget(url)?.href).toBe(href);
  });
  it.each(['xdt-file://open?path=relative.html', 'xdt-file:///tmp/%QQ.html', 'xdt-file://open?path=%00', 'xdt-file://other/index.html'])('rejects malformed or relative target %s', (url) => {
    expect(classifyChatPathLinkTarget(url)).toBeNull();
  });
});

describe('splitChatPathLineSuffix', () => {
  it('拆 path:line 与 path:line:column', () => {
    expect(splitChatPathLineSuffix('src/App.tsx:42')).toEqual({ href: 'src/App.tsx', line: 42 });
    expect(splitChatPathLineSuffix('src/App.tsx:42:7')).toEqual({ href: 'src/App.tsx', line: 42, column: 7 });
  });

  it('拆 path:start-end 行区间(取起始行)', () => {
    expect(splitChatPathLineSuffix('src/App.tsx:10-20')).toEqual({ href: 'src/App.tsx', line: 10 });
  });

  it('非法区间 / 非数字后缀原样返回', () => {
    expect(splitChatPathLineSuffix('src/App.tsx:20-10')).toEqual({ href: 'src/App.tsx:20-10' });
    expect(splitChatPathLineSuffix('foo:bar')).toEqual({ href: 'foo:bar' });
  });

  it('http URL 不拆(端口冒号不是行号)', () => {
    expect(splitChatPathLineSuffix('http://x.com:8080')).toEqual({ href: 'http://x.com:8080' });
  });

  // 与桌面端 markdownTarget.splitLocalLineSuffix 同形:覆盖列号(`#L2699C5`/`#L2699:5`)、
  // 省略第二个 L 的区间(`#L90-150`)及带列号区间(`#L90C5-L150C20`),拒绝反向区间。
  // 生产入口：splitChatPathLineSuffix / classifyChatPathLinkTarget。最小失败输入：'file:///C:/repo/server.ts#L2699C5'。tier：unit。
  it.each([
    ['file:///C:/repo/server.ts#L90-150', { href: 'file:///C:/repo/server.ts', line: 90 }],
    ['file:///C:/repo/server.ts#L2699C5', { href: 'file:///C:/repo/server.ts', line: 2699, column: 5 }],
    ['file:///C:/repo/server.ts#L2699:5', { href: 'file:///C:/repo/server.ts', line: 2699, column: 5 }],
    ['file:///C:/repo/server.ts#L90C5-L150C20', { href: 'file:///C:/repo/server.ts', line: 90, column: 5 }],
    ['file:///C:/repo/server.ts#L90C5-90C20', { href: 'file:///C:/repo/server.ts', line: 90, column: 5 }],
    ['file:///C:/repo/server.ts#L36-25', { href: 'file:///C:/repo/server.ts#L36-25' }],
    ['file:///C:/repo/server.ts#L12C10-L12C5', { href: 'file:///C:/repo/server.ts#L12C10-L12C5' }],
    ['file:///C:/repo/server.ts#L12:5-L10:1', { href: 'file:///C:/repo/server.ts#L12:5-L10:1' }],
  ])('拆 #L 列号与区间变体 %s', (input, expected) => {
    expect(splitChatPathLineSuffix(input)).toEqual(expected);
  });
});

describe('looksLikeFilePath / looksLikeBareFileReference', () => {
  it('接受相对带分隔符带扩展 / 绝对 / Windows 绝对', () => {
    expect(looksLikeFilePath('src/App.tsx')).toBe(true);
    expect(looksLikeFilePath('./docs/readme.md')).toBe(true);
    expect(looksLikeFilePath('/Users/me/foo.md')).toBe(true);
    expect(looksLikeFilePath('C:\\proj\\foo.ts')).toBe(true);
  });

  it('拒绝命令 / URL / 目录尾斜杠', () => {
    expect(looksLikeFilePath('npm run build')).toBe(false);
    expect(looksLikeFilePath('https://x.com/a.ts')).toBe(false);
    expect(looksLikeFilePath('src/components/')).toBe(false);
  });

  it('裸文件名走 bare reference', () => {
    expect(looksLikeBareFileReference('package.json')).toBe(true);
    expect(looksLikeBareFileReference('useState')).toBe(false);
  });
});

describe('classifyInlineCodePathCandidate', () => {
  it('文件路径 + 行号 → 候选', () => {
    expect(classifyInlineCodePathCandidate('src/App.tsx:42')).toEqual({
      href: 'src/App.tsx',
      line: 42,
      directoryShape: false,
      ambiguousShape: false,
    });
  });

  it('目录尾斜杠 → 去尾杠 + directoryShape', () => {
    expect(classifyInlineCodePathCandidate('src/components/')).toEqual({
      href: 'src/components',
      directoryShape: true,
      ambiguousShape: false,
    });
    expect(classifyInlineCodePathCandidate('./Skills/')).toEqual({
      href: './Skills',
      directoryShape: true,
      ambiguousShape: false,
    });
  });

  it('无分隔符无扩展的目录名(如 src)不候选,含分隔符无扩展候选', () => {
    // 裸词太误伤(useState / src),必须有路径形状信号。
    expect(classifyInlineCodePathCandidate('src')).toBeNull();
    expect(classifyInlineCodePathCandidate('src/components')).toEqual({
      href: 'src/components',
      directoryShape: false,
      // 有分隔符但无扩展名 → 与 `and/or` 同形,进歧义档(仍是候选,只是点亮需远端确认)。
      ambiguousShape: true,
    });
  });

  it('标识符 / 命令 / scheme / 多行 / 带首尾空白不候选', () => {
    expect(classifyInlineCodePathCandidate('useState')).toBeNull();
    expect(classifyInlineCodePathCandidate('pnpm --filter desktop typecheck')).toBeNull();
    expect(classifyInlineCodePathCandidate('mailto:a@b.com')).toBeNull();
    expect(classifyInlineCodePathCandidate('git+ssh://host/repo')).toBeNull();
    expect(classifyInlineCodePathCandidate('a.ts\nb.ts')).toBeNull();
    expect(classifyInlineCodePathCandidate(' src/App.tsx')).toBeNull();
  });

  it('裸文件名候选(存在性交给远端 stat)', () => {
    expect(classifyInlineCodePathCandidate('package.json')).toEqual({
      href: 'package.json',
      directoryShape: false,
      // 裸文件名 → 与 `array.map` 同形,进歧义档。
      ambiguousShape: true,
    });
  });
});

describe('classifyChatPathLinkTarget', () => {
  // #13617: the preview reads href as a filename and receives its initial line separately.
  it.each([
    ['#L117', 117],
    ['#L117-L124', 117],
    ['', undefined],
  ] as const)('opens a local Dart link with suffix "%s"', (suffix, line) => {
    const href = 'navigator_history_provider.dart';
    const target = classifyChatPathLinkTarget(href + suffix);
    expect(target?.href).toBe(href);
    expect(target?.line).toBe(line);
  });

  it('绝对路径 + 行号后缀 → 候选(截图实例形态)', () => {
    expect(classifyChatPathLinkTarget('/Users/me/proj/README.md:17')).toEqual({
      href: '/Users/me/proj/README.md',
      line: 17,
      directoryShape: false,
      ambiguousShape: false,
    });
  });

  it('相对 / Windows / file:// / 目录尾斜杠', () => {
    expect(classifyChatPathLinkTarget('src/App.tsx')).toEqual({
      href: 'src/App.tsx',
      directoryShape: false,
      ambiguousShape: false,
    });
    expect(classifyChatPathLinkTarget('C:\\proj\\a.json')).toEqual({
      href: 'C:\\proj\\a.json',
      directoryShape: false,
      ambiguousShape: false,
    });
    expect(classifyChatPathLinkTarget('file:///Users/me/a.md')).toEqual({
      href: 'file:///Users/me/a.md',
      directoryShape: false,
      ambiguousShape: false,
    });
    expect(classifyChatPathLinkTarget('brand/liz-logo/')).toEqual({
      href: 'brand/liz-logo',
      directoryShape: true,
      ambiguousShape: false,
    });
  });

  it('http / 锚点 / mailto / 非路径形状 → null', () => {
    expect(classifyChatPathLinkTarget('https://x.com/a.ts')).toBeNull();
    expect(classifyChatPathLinkTarget('#section')).toBeNull();
    expect(classifyChatPathLinkTarget('mailto:a@b.com')).toBeNull();
    expect(classifyChatPathLinkTarget('xdt-maker://session/abc')).toBeNull();
    expect(classifyChatPathLinkTarget('2')).toBeNull();
  });
});

describe('resolveChatAbsPath', () => {
  it.each([
    ['C:/repo', 'E:/'],
    ['/home/user', '/E:'],
  ])('保留盘根链接 /E:/ 经目录分类后的身份（%s）', (workdir, expected) => {
    const candidate = classifyChatPathLinkTarget('/E:/');
    expect(candidate).not.toBeNull();
    if (candidate) expect(resolveChatAbsPath(candidate.href, workdir)).toBe(expected);
  });

  // Target-workdir semantics: a phone must not reinterpret a POSIX host's
  // literal /E: directory as a Windows drive, or keep the extra slash on Windows.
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
  ])('按目标工作目录 %s 解析 %s', (workdir, href, expected) => {
    expect(resolveChatAbsPath(href, workdir)).toBe(expected);
  });

  it('POSIX workdir join 相对路径', () => {
    expect(resolveChatAbsPath('src/App.tsx', '/w/proj')).toBe('/w/proj/src/App.tsx');
    expect(resolveChatAbsPath('./a.md', '/w/proj/')).toBe('/w/proj/./a.md');
  });

  it('Windows workdir 按反斜杠 join 并归一 href 分隔符', () => {
    expect(resolveChatAbsPath('src/App.tsx', 'C:\\proj')).toBe('C:\\proj\\src\\App.tsx');
  });

  it('绝对路径原样返回', () => {
    expect(resolveChatAbsPath('/abs/x.ts', '/w')).toBe('/abs/x.ts');
    expect(resolveChatAbsPath('D:\\x\\y.ts', 'C:\\proj')).toBe('D:\\x\\y.ts');
  });

  it('file:// 解包(含 Windows 形态)', () => {
    expect(resolveChatAbsPath('file:///w/a.ts', '/w')).toBe('/w/a.ts');
    expect(resolveChatAbsPath('file:///C:/x/a.ts', 'C:\\proj')).toBe('C:/x/a.ts');
  });

  // file://host/share/… 曾被剥成 host/share/… 再拼到 workdir 上,远端 stat 到的是 workdir
  // 里的另一个文件;localhost 与盘符误写 file://C:/ 维持本机路径语义;host 为 `.`/`..`/`?`
  // (含转义写法)维持旧的解码原文,不得拼出设备命名空间 `\\.\` / `\\?\`。
  it.each([
    ['file://nas/share/a%20b.pdf', 'C:\\proj', '\\\\nas\\share\\a b.pdf'],
    ['file://nas/share/x.pdf', '/w', '\\\\nas\\share\\x.pdf'],
    ['\\\\nas\\share\\x.pdf', '/w', '\\\\nas\\share\\x.pdf'],
    ['file://localhost/C:/x/a.ts', 'C:\\proj', 'C:/x/a.ts'],
    ['file://LOCALHOST/w/a.ts', '/w', '/w/a.ts'],
    // localhost 不可能指向共享:多余的前导分隔符仍是本机路径,不得变成 //nas。
    ['file://localhost//nas/share/x.pdf', 'C:\\proj', '/nas/share/x.pdf'],
    ['file://localhost/\\nas\\share\\x.pdf', 'C:\\proj', '/nas\\share\\x.pdf'],
    ['file://C:/x/a.ts', 'C:\\proj', 'C:/x/a.ts'],
    // 与桌面端 localPathResolver 同形:Windows 盘符带多余前导斜杠绝非 UNC 主机名,
    // 需还原为本机盘符路径以免被 isUncPathOutsideWorkdir 误拦。
    ['file:////C:/x/a.ts', 'C:\\proj', 'C:/x/a.ts'],
    ['file://///d:/x/a.ts', 'C:\\proj', 'd:/x/a.ts'],
    ['file:////C:', 'C:\\proj', 'C:/'],
    // POSIX 宿主下保留 `//C:/...` 绝对路径身份,不退化成相对路径。
    ['file:////C:/x/a.ts', '/w', '//C:/x/a.ts'],
    ['file:////C:', '/w', '//C:'],
    ['file://./docs/a.md', 'C:\\proj', './docs/a.md'],
    ['file://%2E%2E/a.md', '/w', '../a.md'],
    ['file://?/C:/x', 'C:\\proj', '?/C:/x'],
  ])('%s 不拼到 workdir(%s)上', (href, workdir, expected) => {
    expect(resolveChatAbsPath(href, workdir)).toBe(expected);
  });

  it('file:// 含非法百分号序列不 throw,回退原文', () => {
    expect(resolveChatAbsPath('file:///w/50%off.md', '/w')).toBe('/w/50%off.md');
  });
});

describe('toWorkdirRel', () => {
  it('POSIX:workdir 内 → POSIX 相对;`.` 段归一', () => {
    expect(toWorkdirRel('/w/proj', '/w/proj/src/a.ts')).toBe('src/a.ts');
    expect(toWorkdirRel('/w/proj', '/w/proj/./src/a.ts')).toBe('src/a.ts');
  });

  it('POSIX:workdir 外 / 自身 / `..` 逃逸 → null', () => {
    expect(toWorkdirRel('/w/proj', '/etc/passwd')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj/../x')).toBeNull();
    // 前缀相似但不是路径边界:/w/proj2 不在 /w/proj 内。
    expect(toWorkdirRel('/w/proj', '/w/proj2/a.ts')).toBeNull();
  });

  it('Windows:大小写不敏感前缀,输出 POSIX 分隔', () => {
    expect(toWorkdirRel('C:\\Proj', 'c:\\proj\\src\\a.ts')).toBe('src/a.ts');
    expect(toWorkdirRel('C:\\Proj', 'D:\\other\\a.ts')).toBeNull();
  });

  it('风格不匹配 → null', () => {
    expect(toWorkdirRel('/w/proj', 'C:\\x\\a.ts')).toBeNull();
  });
});

describe('dropDotSegments', () => {
  it('去 `.` 段并保留绝对前缀', () => {
    expect(dropDotSegments('/w/./a')).toBe('/w/a');
    expect(dropDotSegments('./a/b')).toBe('a/b');
  });
});

describe('isAbsolutePathShape / pathDisplayName', () => {
  it('绝对形态:POSIX 与 Windows 盘符;相对路径不算', () => {
    expect(isAbsolutePathShape('/tmp/a.png')).toBe(true);
    expect(isAbsolutePathShape('C:\\tmp\\a.png')).toBe(true);
    expect(isAbsolutePathShape('src/a.ts')).toBe(false);
    expect(isAbsolutePathShape('a.ts')).toBe(false);
  });

  it('显示名取最后一段,兼容反斜杠与尾分隔符', () => {
    expect(pathDisplayName('/tmp/cindy-web-hero.png')).toBe('cindy-web-hero.png');
    expect(pathDisplayName('C:\\tmp\\shot.png')).toBe('shot.png');
    expect(pathDisplayName('src/components/')).toBe('components');
    expect(pathDisplayName('a.md')).toBe('a.md');
  });
});

describe('canOpenChatPathChip', () => {
  it('文件始终可开(workdir 内 relPath / workdir 外 null 均可)', () => {
    expect(canOpenChatPathChip('file', 'src/a.ts')).toBe(true);
    expect(canOpenChatPathChip('file', null)).toBe(true);
  });

  it('目录仅 workdir 内可开(文件浏览器以 workdir 为根)', () => {
    expect(canOpenChatPathChip('directory', 'src/components')).toBe(true);
    expect(canOpenChatPathChip('directory', null)).toBe(false);
  });
});

describe('歧义候选的点亮门槛(DESIGN.md §14.5 规则 5)', () => {
  // 缺陷背景:行内 code 的候选口径必须宽松(`src/components` 这类真实目录引用与
  // `and/or` 词法完全同形,想排除后者就会连前者一起砍掉),而手机端对 verdict
  // `unknown`(链路断)是乐观点亮的 —— 两者叠起来,链路一抖满屏普通行内 code 就变成
  // 可点的假链接。精度靠 ambiguousShape 在点亮门槛上分档,而不是靠砍候选。
  const ambiguity = (text: string) => {
    const c = classifyInlineCodePathCandidate(text);
    if (!c) return 'not-candidate';
    return c.ambiguousShape ? 'needs-confirmation' : 'optimistic-ok';
  };

  it('形状明确是路径 → 断链时仍乐观点亮(不因断链把整条消息 chip 全灭)', () => {
    expect(ambiguity('src/App.tsx')).toBe('optimistic-ok');
    expect(ambiguity('/Users/me/out/hero.png')).toBe('optimistic-ok');
    expect(ambiguity('C:\\proj\\a.ts')).toBe('optimistic-ok');
    expect(ambiguity('src/components/')).toBe('optimistic-ok'); // 尾斜杠 = 显式目录信号
  });

  it('与属性访问同形的裸名 → 必须远端确认才点亮', () => {
    for (const sample of ['array.map', 'console.log', 'Date.now', 'obj.value', 'React.memo', '1.2', 'v1.0']) {
      expect(ambiguity(sample), sample).toBe('needs-confirmation');
    }
    // 真实裸文件名与它们同形,同样进歧义档 —— 存在即点亮,不存在保持纯文本。
    expect(ambiguity('package.json')).toBe('needs-confirmation');
  });

  it('分隔符无扩展 → 同档:真实目录可点,and/or 这类永不存在自然不点亮', () => {
    expect(ambiguity('src/components')).toBe('needs-confirmation');
    for (const sample of ['and/or', 'read/write', 'n/a', 'w/o', 'A/B', 'text/plain']) {
      expect(ambiguity(sample), sample).toBe('needs-confirmation');
    }
  });

  // ── 点亮门槛对**所有候选来源**同口径(不变量 B)────────────────────────────
  // 这里曾断言「显式链接不进歧义档」并钉住了实现 —— 那是把 §14.5 **规则 4(候选门槛)**
  // 的来源豁免误用到**规则 5(点亮门槛)**上。作者声明「这是链接」并不能让远端在链路断
  // 时知道 package.json 是否存在,而点亮了却点不开正是规则 1 要防的反例;桌面
  // isAmbiguousPathShape 对全部 local-candidate 一视同仁,两端曾因此不对称
  // (PR #1144 review 实捉,2026-07-31 检查点统一)。
  const linkAmbiguity = (url: string) => {
    const c = classifyChatPathLinkTarget(url);
    if (!c) return 'not-candidate';
    return c.ambiguousShape ? 'needs-confirmation' : 'optimistic-ok';
  };

  it('显式链接的点亮门槛与行内 code 完全一致(逐样本对照,不留来源豁免)', () => {
    for (const sample of [
      '/Users/me/out/hero.png', 'src/App.tsx', 'C:\\proj\\a.ts', 'src/components/',
      'package.json', 'array.map', 'src/components', 'and/or', 'text/plain',
    ]) {
      expect(linkAmbiguity(sample), `链接入口 ${sample} 与行内 code 不同档`)
        .toBe(ambiguity(sample));
    }
  });

  it('候选门槛的来源豁免仍在:链接入口比行内 code 宽(规则 4 未被连带收紧)', () => {
    // 宽松兜底(looksLikeLocalHref)是链接入口独有的;修点亮门槛不得顺手砍掉它,
    // 否则这些目标会连候选都进不去、连 stat 都不发,变成能力倒退。
    expect(classifyChatPathLinkTarget('2')).toBeNull(); // 非路径形状仍拒
    for (const sample of ['package.json', 'src/components']) {
      expect(classifyChatPathLinkTarget(sample), `${sample} 掉出候选`).not.toBeNull();
    }
  });

  it('绝对路径永不歧义,**且不要求扩展名** —— 最明确的形态不得被判成最可疑的', () => {
    // 判据不能靠 looksLikeFilePath 顺带:它的 URL_SCHEME_RE 排除是为「别把 https://
    // 当本地路径」写的、POSIX 分支要求扩展名是为「别让无扩展名引用触发预览」写的。
    // 照抄就会继承一串与歧义判定无关的排除 —— 同一根因的两个分支:
    for (const sample of [
      'file:///Users/me/a.md',          // ← URL_SCHEME_RE 分支(检查点自查发现)
      'file:///Users/me/no-ext',
      '/etc/hosts',                     // ← POSIX 要扩展名分支(review 实捉)
      '/usr/bin/node',
      '/Users/dash/Code/Cindy',
      'C:\\Windows\\System32',          // ← Windows 盘符(本就为真,一并钉住)
    ]) {
      expect(linkAmbiguity(sample), sample).toBe('optimistic-ok');
      expect(ambiguity(sample), `行内 code 入口 ${sample} 不同档`).toBe('optimistic-ok');
    }
  });

  it('已知取舍:以 `/` 开头的正则字面量会跟着进乐观点亮档', () => {
    // `/\d+/g` 这类以 `/` 开头、不以 `/` 结尾的正则字面量,形状上与 POSIX 绝对路径
    // 无法区分,于是断链时也会被乐观点亮、点了必失败。刻意接受:
    //   - 链路正常时它 stat 回 nonfile → 纯文本,只影响断链这一个降级态;
    //   - 代价的另一边是 /etc/hosts、/usr/bin/node、/Users/... 这类**开发对话里最常见
    //     的绝对路径**在断链时全部不点亮,那个错更醒目也更常见;
    //   - 若为它收紧,就要在词法层区分正则与路径,那正是「靠形状排除必然连真的一起砍」
    //     的老问题(§14.5 规则 4 的教训)。
    // 用例把它写成**显式已知项**而不是留白,避免后人当成新 bug 又反向改一轮。
    expect(ambiguity('/\\d+/g')).toBe('optimistic-ok');
    // 以 `/` 结尾的正则字面量走目录分支,本来就非歧义 —— 行为无变化。
    expect(ambiguity('/^\\d+$/')).toBe('optimistic-ok');
  });

  it('正文裸路径入口不受影响:词法强制带扩展名 → 恒非歧义', () => {
    // 这条钉住「修链接入口不是一刀切全判歧义」:裸路径的能力必须一寸不退。
    const prose = '见 src/App.tsx、./a/b.py、../x/y.json、/abs/hero.png 与 C:\\p\\a.ts';
    let from = 0;
    const hits: string[] = [];
    for (;;) {
      const m = findBareFilePathMatch(prose, from);
      if (!m) break;
      hits.push(m.value);
      from = m.end;
    }
    expect(hits.length).toBeGreaterThanOrEqual(5);
    for (const value of hits) {
      expect(linkAmbiguity(value), `裸路径 ${value} 被降级成需确认`).toBe('optimistic-ok');
    }
  });
});

describe('chatPathLabelReadsAsFileReference(决定手写链接是否保留等宽 chip)', () => {
  // 桌面 shouldRenderCodeReferenceLabel 的移植,两端口径需同步。
  const c = (url: string) => {
    const cand = classifyChatPathLinkTarget(url);
    expect(cand, `期望 ${url} 是路径候选`).not.toBeNull();
    return cand!;
  };

  it('label 是 href 原文 / 末段文件名 / 文件名带行号 → 是文件引用', () => {
    const url = '/Users/me/proj/README.md:17';
    const cand = c(url);
    expect(chatPathLabelReadsAsFileReference('/Users/me/proj/README.md', cand, url)).toBe(true);
    expect(chatPathLabelReadsAsFileReference(url, cand, url)).toBe(true);
    expect(chatPathLabelReadsAsFileReference('README.md', cand, url)).toBe(true);
    expect(chatPathLabelReadsAsFileReference('README.md:17', cand, url)).toBe(true);
  });

  it('label 自身长得像路径 / 文件名 → 形状兜底也算', () => {
    const url = 'docs/design-rules/DESIGN.md';
    expect(chatPathLabelReadsAsFileReference('src/App.tsx', c(url), url)).toBe(true);
    expect(chatPathLabelReadsAsFileReference('package.json', c(url), url)).toBe(true);
  });

  it('散文 label → 不是文件引用(走正文字体 + 下划线)', () => {
    const url = 'docs/design-rules/DESIGN.md';
    expect(chatPathLabelReadsAsFileReference('看这份规则', c(url), url)).toBe(false);
    expect(chatPathLabelReadsAsFileReference('设计规范', c(url), url)).toBe(false);
    expect(chatPathLabelReadsAsFileReference('', c(url), url)).toBe(false);
    expect(chatPathLabelReadsAsFileReference('第一行\n第二行', c(url), url)).toBe(false);
  });
});

describe('findBareFilePathMatch(正文纯文本裸路径词法)', () => {
  // 用例逐条对照桌面 apps/desktop/src/renderer/__tests__/remarkLocalPathLinks.test.ts,
  // 两端口径必须一致;桌面那份改了这份要跟。
  /** 从头扫一遍,列出全部命中(桌面 linkUrls 的等价物)。 */
  const allValues = (text: string): string[] => {
    const out: string[] = [];
    let cursor = 0;
    for (;;) {
      const match = findBareFilePathMatch(text, cursor);
      if (!match) return out;
      out.push(match.value);
      cursor = match.end;
    }
  };

  // ── 应该识别的场景 ──

  it('正文里的相对路径(带分隔符 + 扩展名),并给出精确区间', () => {
    const match = findBareFilePathMatch('见 src/App.tsx 第 20 行', 0);
    expect(match).toEqual({ index: 2, end: 13, value: 'src/App.tsx' });
    // 区间外是纯文本,分词层据此切前后两段。
    expect('见 src/App.tsx 第 20 行'.slice(0, match!.index)).toBe('见 ');
    expect('见 src/App.tsx 第 20 行'.slice(match!.end)).toBe(' 第 20 行');
  });

  it('深层相对路径', () => {
    expect(allValues('改的是 apps/desktop/src/main/pathResolver.ts 这个文件'))
      .toEqual(['apps/desktop/src/main/pathResolver.ts']);
  });

  it('Windows 绝对路径', () => {
    expect(allValues('文件在 C:\\Users\\me\\proj\\app.tsx 里')).toEqual(['C:\\Users\\me\\proj\\app.tsx']);
  });

  it('POSIX 绝对路径', () => {
    expect(allValues('路径 /Users/me/proj/app.tsx 打开看看')).toEqual(['/Users/me/proj/app.tsx']);
  });

  it('带 :line / :line:column 行号后缀整体进 value,渲染层再拆', () => {
    expect(allValues('见 src/App.tsx:42 那行')).toEqual(['src/App.tsx:42']);
    expect(allValues('见 src/App.tsx:42:7 那列')).toEqual(['src/App.tsx:42:7']);
  });

  it('一段里多个路径都识别', () => {
    expect(allValues('对比 src/a.ts 和 src/b.ts')).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('剥两侧包裹标点:括号 / 句末逗号 / 前置 ASCII 冒号', () => {
    expect(allValues('(见 src/App.tsx)')).toEqual(['src/App.tsx']);
    expect(allValues('改了 src/App.tsx,然后呢')).toEqual(['src/App.tsx']);
    expect(allValues('文件:src/App.tsx。完')).toEqual(['src/App.tsx']);
  });

  it('含 CJK 目录名的相对路径', () => {
    expect(allValues('在 docs/设计稿/index.md 里')).toEqual(['docs/设计稿/index.md']);
  });

  it('./ ../ 锚点的相对路径(单层也认;`~/` 见下条,刻意不认)', () => {
    expect(allValues('打开 ./foo.md 看')).toEqual(['./foo.md']);
    expect(allValues('在 ../sib/foo.json 里')).toEqual(['../sib/foo.json']);
  });

  it('图片扩展名同样识别(桌面「点开看图」的手机对等入口)', () => {
    expect(allValues('生成好了:/Users/me/out/hero.png 看看'))
      .toEqual(['/Users/me/out/hero.png']);
  });

  it('from 之后才开始扫(分词器按 cursor 推进)', () => {
    const text = 'a/b.ts 和 c/d.ts';
    expect(findBareFilePathMatch(text, 0)?.value).toBe('a/b.ts');
    expect(findBareFilePathMatch(text, 6)?.value).toBe('c/d.ts');
  });

  // ── 不应该识别的场景 ──

  it('裸文件名(无分隔符)不识别——正文里太歧义(严于 inline code)', () => {
    expect(allValues('改一下 package.json 配置')).toEqual([]);
    // 同一串在 inline code 形态下是候选,口径差异是刻意的。
    expect(looksLikeBareFileReference('package.json')).toBe(true);
  });

  it('普通带斜杠的词不识别:and/or、读写比', () => {
    expect(allValues('支持 and/or 两种')).toEqual([]);
    expect(allValues('读/写 比例')).toEqual([]);
  });

  it('URL 不识别(裸文本形态)', () => {
    expect(allValues('看 https://example.com/path/page 这个')).toEqual([]);
    // 带扩展名的 URL 同样不被切出内部路径段(左边界卡死 + scheme 复核)。
    expect(allValues('图在 https://example.com/a/b.png')).toEqual([]);
  });

  it('目录(尾部分隔符)不识别', () => {
    expect(allValues('放在 src/components/ 下')).toEqual([]);
  });

  it('`~/` 不识别 —— 本仓任何一层都不展开 `~`,识别了必然指向错误路径', () => {
    // renderer 的 resolveChatAbsPath / resolveLocalPath 只做 join,被控端的
    // fs:stat-path / fs:resolve-path 也不展开 → `~/logs/app.log` 会被 stat 成
    // `<workdir>/~/logs/app.log`:链路正常时判 nonfile 白发一次 stat,链路断时还会按
    // 「绝对形状」乐观点亮、点开错误地址(PR #1144 review 实捉)。
    expect(allValues('日志在 ~/logs/app.log')).toEqual([]);
    expect(allValues('见 ~\\logs\\app.log')).toEqual([]);
    // 只删锚点里的 `~` 是不够的:SEG 含 `~`,`(?:SEG SEP)+` 一样能吃下 `~/`。
    // 这两条钉住负向前瞻真的生效,而不是"看起来改了"。
    expect(allValues('见 ~/a/b.ts 与 ~/c.md')).toEqual([]);
    // 但 `~` 的**中段**用途不受影响(备份文件名、短名目录)。
    expect(allValues('见 docs/a~1/b.ts')).toEqual(['docs/a~1/b.ts']);
    expect(allValues('见 src/old~.ts')).toEqual(['src/old~.ts']);
  });

  it('未支持字符出现在**首个分隔符之前**时同样不识别(白名单判据)', () => {
    // 上一版用「run 前缀已含分隔符」的黑名单,假设未支持字符在首个分隔符之后,于是
    // 括号在第一个 `/` 之前的形态绕过去了,还切出个绝对路径(PR #1144 review 实捉)。
    expect(allValues('见 foo(bar)/src/index.ts')).toEqual([]);
    expect(allValues('见 foo#bar/src/index.ts')).toEqual([]);
    expect(allValues('见 a%b/c.ts')).toEqual([]);
    // 白名单里的字符仍放行:包裹用的开括号 / 引号、`文件:` 冒号、列表分隔符、
    // 以及字面 HTML 的 `>`(元素内容里的路径按既有口径仍识别)。
    expect(allValues('见(src/a.ts)')).toEqual(['src/a.ts']);
    expect(allValues('文件:src/App.tsx。完')).toEqual(['src/App.tsx']);
    expect(allValues('改了 src/a.ts,src/b.ts')).toEqual(['src/a.ts', 'src/b.ts']);
    // `=` 刻意不在白名单:`--config=src/a.json` 不点亮,换取 `docs/a=b/c.md` 不切出错误前缀。
    expect(allValues('跑 --config=src/a.json')).toEqual([]);
  });

  it('复合标点后的行号后缀截断同样拒绝', () => {
    // `.` / `:` 本身要放过(句末句点 / 冒号),但它们后面还跟 token 字符时说明截断了
    // 一段复合后缀,留下错误行号 + 正文残渣,而且链路正常时也会点亮(review 实捉)。
    expect(allValues('见 src/a.ts:12.5')).toEqual([]);
    expect(allValues('见 src/a.ts:12:foo')).toEqual([]);
    // 连续标点不得绕过:只看紧邻一个字符时,第二个标点(非 token 字符)会放行错误前缀。
    // 这一处被连续挖了三轮,故改成跳过整串标点再判(混合的 `:.:` 也是同一条路)。
    expect(allValues('见 src/a.ts:12..5')).toEqual([]);
    expect(allValues('见 src/a.ts:12::foo')).toEqual([]);
    expect(allValues('见 src/a.ts:12:.:foo')).toEqual([]);
    // 句末连写的省略号仍保住(跳完标点后没有 token 字符)。
    expect(allValues('见 src/a.ts...')).toEqual(['src/a.ts']);
    // 句末标点仍保住。
    expect(allValues('见 src/a.ts.')).toEqual(['src/a.ts']);
    expect(allValues('见 src/a.ts:')).toEqual(['src/a.ts']);
    expect(allValues('见 src/a.png:12 行')).toEqual(['src/a.png:12']);
  });

  it('未支持字符把 token 断开时,不从中段起匹配', () => {
    // `( ) # %` 等字符不在 SEG 里,会把一条真实路径断开,而左边界不挡它们 → 正则从
    // 断点后重新起匹配,切出的后缀(往往还是绝对路径)是错误目标,断链时会被乐观点亮
    // (PR #1144 review 实捉)。判据是「同一 run 内已出现分隔符」,所以这类字符**不需要
    // 逐个枚举**,以后出现别的未支持字符也自动覆盖。
    expect(allValues('见 packages/foo(bar)/src/index.ts')).toEqual([]);
    expect(allValues('见 docs/50%off/a.md')).toEqual([]);
    expect(allValues('见 docs/a#b/c.md')).toEqual([]);
    // 但列表分隔符后允许重启 —— 那是真的两条路径,不是被断开的一条。
    expect(allValues('改了 src/a.ts,src/b.ts')).toEqual(['src/a.ts', 'src/b.ts']);
    // 括号包裹整条路径(而不是出现在路径中间)照常识别。
    expect(allValues('见(src/a.ts)')).toEqual(['src/a.ts']);
  });

  it('行号后缀被截断时整条拒绝,不留错误行号', () => {
    // 正则自带的右边界只管到扩展名,整段 LINE_SUFFIX 之后没有边界:超长行号会被截成
    // 合法长度、非数字尾巴会被丢在正文里,点开还会跳到错误行(review 实捉)。
    expect(allValues('见 src/a.ts:12345678')).toEqual([]);
    expect(allValues('见 src/a.ts:12foo')).toEqual([]);
    // 合法行号照常;`:` 不进右边界,所以句末冒号不会把整条路径判废。
    expect(allValues('见 src/a.png:12 行')).toEqual(['src/a.png:12']);
    expect(allValues('见 src/a.ts:')).toEqual(['src/a.ts']);
  });

  it('含空格路径的中段不识别 —— 切出的后缀是错误目标', () => {
    // 含空格路径本就不支持(段内不许有空白),但左边界不挡空格,正则会从空格后重新起
    // 匹配,切出一个错误后缀 join 到 workdir 上;它形状是「分隔符+扩展名」= 非歧义,
    // 断链时还会被乐观点亮、点开错误目标(PR #1144 review 实捉)。
    expect(allValues('日志在 C:\\Program Files\\Cindy\\app.log')).toEqual([]);
    expect(allValues('见 /Users/me/My Folder/a.txt')).toEqual([]);
    // 「前片段不以扩展名收尾」这一条不能省:空格相邻的两条真路径必须都保住 ——
    // 前一条以 .ts 收尾说明它自己就是完整路径,不是被空格截断的前半段。
    expect(allValues('修改了 src/a.ts src/b.ts')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(allValues('解包 dist/app.tar.gz src/b.ts')).toEqual(['dist/app.tar.gz', 'src/b.ts']);
    // 普通散文前缀不受影响(不含分隔符)。
    expect(allValues('对比 src/a.ts 和 src/b.ts')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(allValues('见 src/App.tsx')).toEqual(['src/App.tsx']);
    // 已知误伤,写成显式用例:散文里紧挨着一个「含分隔符、无扩展名」的片段时会被连坐。
    // 代价是少点亮一条、文本仍可读(§14.5:宁可少点亮一个真目录,不可多点亮一片假链接)。
    expect(allValues('见 /etc src/a.ts')).toEqual([]);
    // 换行不算被空格截断:下一行的路径照常识别。
    expect(allValues('C:\\Program\n见 src/a.ts')).toEqual(['src/a.ts']);
  });

  it('右边界覆盖全部段内字符与分隔符,不切出错误前缀', () => {
    // 只排除字母数字不够:SEG 还允许 `_ ~ @ + -` 与 CJK,分隔符也会漏过去。切出的前缀
    // 形状上是「分隔符+扩展名」= 非歧义,断链时会被点亮、点开错误地址,后半段还留成
    // 孤立文本(PR #1144 review 实捉;上一轮只挡住「超长扩展名」一种)。
    expect(allValues('见 src/foo.ts/bar')).toEqual([]);
    expect(allValues('见 src/file.tsx_backup')).toEqual([]);
    expect(allValues('见 src/foo.ts~')).toEqual([]);
    // 但 `.` 与 `:` 刻意不排除 —— 句末英文句点与合法行号后缀是最常见的紧随字符,
    // 把 `.` 加进边界会让整条失配(SEG 含 `.`,回溯也救不回来)。
    expect(allValues('见 src/a.ts.')).toEqual(['src/a.ts']);
    expect(allValues('见 src/a.png:12 行')).toEqual(['src/a.png:12']);
    // 既有行为不变:CJK 黏连仍整串吞(已知限制)、多段扩展名与查询串照旧。
    expect(allValues('改了 a/b.ts和c/d.ts')).toEqual(['a/b.ts和c/d.ts']);
    expect(allValues('解包 dist/app.tar.gz')).toEqual(['dist/app.tar.gz']);
  });

  it('超长扩展名整条不识别,**不得截断成前 10 个字符**', () => {
    // 没有右边界时 `\.[A-Za-z0-9]{1,10}` 会贪心吃前 10 个字符然后收工:
    //   src/file.typescriptreact → 候选 `src/file.typescript` + 正文残留 `react`
    // 而截断后的前缀形状是「分隔符+扩展名」= 非歧义,断链时会被加下划线、允许点击,
    // 点开的是一个**不存在的错误路径**(PR #1144 review 实捉)。
    expect(allValues('打开 src/file.typescriptreact 看看')).toEqual([]);
    expect(allValues('见 docs/x.markdownfile')).toEqual([]);
    // 边界两侧各钉一个:恰好 10 个字符仍识别,11 个就整条拒绝。
    expect(allValues('见 a/b.abcdefghij')).toEqual(['a/b.abcdefghij']);
    expect(allValues('见 a/b.abcdefghijk')).toEqual([]);
    // 常见多段扩展名不受影响(SEG 含 `.`,最后一段才是扩展名)。
    expect(allValues('解包 dist/app.tar.gz')).toEqual(['dist/app.tar.gz']);
    // 右边界只排除 ASCII 字母数字:紧跟 CJK / 标点 / 行号后缀的照旧识别。
    expect(allValues('见 src/a.png。')).toEqual(['src/a.png']);
    expect(allValues('见 src/a.png:12 行')).toEqual(['src/a.png:12']);
  });

  it('没有任何分隔符的句子走短路,直接不命中', () => {
    expect(findBareFilePathMatch('这是一句普通的中文,没有任何路径。', 0)).toBeNull();
  });

  it('已知限制:中文紧贴路径无空白边界时,前导中文被并入 token', () => {
    // CJK 既可能是 prose(见)也可能是真实目录名(我的看板),词法层无法区分。
    // 并进去的 token 解析不到真实文件 → 经 stat 闸门后仍是纯文本(与现状一致,非回退)。
    expect(allValues('见src/App.tsx')).toEqual(['见src/App.tsx']);
  });

  it('已知限制:中文黏连两条真路径会吞成一个 token,两条都点不亮', () => {
    // 救它只能把 CJK 当分隔符,但会反过来切断 docs/设计稿/index.md,得不偿失。
    expect(allValues('改了 a/b.ts和c/d.ts')).toEqual(['a/b.ts和c/d.ts']);
  });

  it('负例:版本号 / 宽高比进候选,靠远端 stat 兜底不变 chip', () => {
    // 形状上满足「带分隔符 + 扩展名」,词法层无法排除;stat 判 nonfile → 纯文本。
    expect(allValues('比例 16/9.0 居中')).toEqual(['16/9.0']);
    expect(allValues('记作 a/b.c 即可')).toEqual(['a/b.c']);
  });
});
