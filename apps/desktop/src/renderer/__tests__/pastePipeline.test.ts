import { describe, expect, it } from 'vitest';

import {
  isLongPasteText,
  countPasteLines,
  htmlCarriesOwnChipMarkup,
  findPasteAtomOffset,
  segmentPastedContent,
  trimPathCandidate,
  toWorkdirRelativePath,
  pastedProjectChipAttrs,
  serializeProjectChipText,
  LONG_PASTE_LINE_THRESHOLD,
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_PASTE_MAX_CHARS,
} from '../components/new-chat/pastePipeline';

const SESSION_URL = 'xdt-maker://session/ee59672a-5591-48a7-a44d-aa97e3808c64';
const PROJECT_URL = 'xdt-maker://project/%2FUsers%2Fdash%2FCode%2FTools%2Fxdt-maker';
const WORKDIR = '/Users/alice/Code/Tools/xdt-maker';
const WIN_WORKDIR = 'C:\\Code\\XDMaker';

describe('isLongPasteText / countPasteLines', () => {
  it('folds by line threshold', () => {
    const under = Array(LONG_PASTE_LINE_THRESHOLD - 1).fill('line').join('\n');
    const over = Array(LONG_PASTE_LINE_THRESHOLD).fill('line').join('\n');
    expect(isLongPasteText(under)).toBe(false);
    expect(isLongPasteText(over)).toBe(true);
  });

  it('folds single-line pastes by char threshold (compact JSON / base64)', () => {
    expect(isLongPasteText('x'.repeat(LONG_PASTE_CHAR_THRESHOLD - 1))).toBe(false);
    expect(isLongPasteText('x'.repeat(LONG_PASTE_CHAR_THRESHOLD))).toBe(true);
  });

  it('counts lines for the chip label, including CRLF and a trailing empty line', () => {
    expect(countPasteLines('a')).toBe(1);
    expect(countPasteLines('a\nb\nc')).toBe(3);
    expect(countPasteLines('a\r\nb\r\n')).toBe(3);
  });

  it('detects own chip markup in clipboard HTML (review P2: chip 回环不走管线)', () => {
    expect(htmlCarriesOwnChipMarkup('<span data-pasted-text-chip="" data-pasted-text="x">t</span>')).toBe(true);
    expect(htmlCarriesOwnChipMarkup('<span data-mention-chip="" data-kind="file">a.ts</span>')).toBe(true);
    expect(htmlCarriesOwnChipMarkup('<span data-composer-quote="" data-quote-text="q">q</span>')).toBe(true);
    expect(htmlCarriesOwnChipMarkup('<a href="https://example.com">普通链接</a>')).toBe(false);
  });

  // 测试价值
  // - 生产入口与可观察结果：ChatInput 用此定位器决定是否重建剪贴板结构引用。
  // - Bug 依据：同一 `@/repo/a` 既可能是前面的普通文本，也可能是后面的文件 chip。
  // - 覆盖缺口：重复投影必须按 HTML 顺序定位；HTML 前缀无法精确对应时不得错绑。
  // - 最小失败输入与 tier：重复投影字符串；unit。
  it('uses clipboard ordering to resolve repeated structured-atom text projections', () => {
    const projection = '@/repo/a';
    const htmlPrefix = `literal ${projection} then `;
    const clipboardText = `${htmlPrefix}${projection}`;
    expect(findPasteAtomOffset(clipboardText, projection, 0)).toBeNull();
    expect(findPasteAtomOffset(clipboardText, projection, 0, clipboardText, htmlPrefix.length)).toBe(htmlPrefix.length);
    expect(findPasteAtomOffset(`literal ${projection}`, projection, 0)).toBe(8);
    expect(findPasteAtomOffset(clipboardText, projection, 0, 'unmatched HTML text', htmlPrefix.length)).toBeNull();
  });

  it('falls back to default paste beyond the max cap (DOM attr payload guard)', () => {
    expect(isLongPasteText('x'.repeat(LONG_PASTE_MAX_CHARS))).toBe(true);
    expect(isLongPasteText('x'.repeat(LONG_PASTE_MAX_CHARS + 1))).toBe(false);
  });
});

describe('segmentPastedContent — deep links', () => {
  it('returns null when nothing is transformable', () => {
    expect(segmentPastedContent('普通文本 https://example.com')).toBeNull();
    expect(segmentPastedContent('xdt-maker://other/foo')).toBeNull();
  });

  it('splits bare session and project links out of surrounding text', () => {
    expect(segmentPastedContent(`看 ${SESSION_URL} 和 ${PROJECT_URL} 两个`)).toEqual([
      { kind: 'text', text: '看 ' },
      { kind: 'session', href: SESSION_URL, label: null },
      { kind: 'text', text: ' 和 ' },
      { kind: 'project', href: PROJECT_URL, label: null },
      { kind: 'text', text: ' 两个' },
    ]);
  });

  it('extracts explicit labels from markdown-form links (both kinds)', () => {
    expect(
      segmentPastedContent(`[修复白屏](${SESSION_URL}) 与 [主仓](${PROJECT_URL})`),
    ).toEqual([
      { kind: 'session', href: SESSION_URL, label: '修复白屏' },
      { kind: 'text', text: ' 与 ' },
      { kind: 'project', href: PROJECT_URL, label: '主仓' },
    ]);
  });

  it('keeps square brackets inside markdown labels intact (PR #970 review P1)', () => {
    expect(segmentPastedContent(`[[WIP] 修复白屏](${SESSION_URL})`)).toEqual([
      { kind: 'session', href: SESSION_URL, label: '[WIP] 修复白屏' },
    ]);
    expect(segmentPastedContent(`[[主] 仓库](${PROJECT_URL})`)).toEqual([
      { kind: 'project', href: PROJECT_URL, label: '[主] 仓库' },
    ]);
  });

  it('treats escaped brackets in labels as literals (PR #970 review P1 round 3)', () => {
    expect(segmentPastedContent(`[修复 \\] 白屏](${SESSION_URL})`)).toEqual([
      { kind: 'session', href: SESSION_URL, label: '修复 ] 白屏' },
    ]);
    expect(segmentPastedContent(`[\\[WIP\\] 修复](${SESSION_URL})`)).toEqual([
      { kind: 'session', href: SESSION_URL, label: '[WIP] 修复' },
    ]);
    expect(segmentPastedContent(`[标题\\](${PROJECT_URL})`)).toEqual([
      { kind: 'text', text: '[标题\\](' },
      { kind: 'project', href: PROJECT_URL, label: null },
      { kind: 'text', text: ')' },
    ]);
    expect(segmentPastedContent(`[标题\\\\](${SESSION_URL})`)).toEqual([
      { kind: 'session', href: SESSION_URL, label: '标题\\\\' },
    ]);
  });

  it('strips trailing english punctuation from bare links only', () => {
    expect(segmentPastedContent(`see ${PROJECT_URL}.`)).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'project', href: PROJECT_URL, label: null },
      { kind: 'text', text: '.' },
    ]);
  });

  it('leaves malformed deep links as plain text', () => {
    expect(segmentPastedContent('xdt-maker://session/')).toBeNull();
    expect(segmentPastedContent('xdt-maker://project/')).toBeNull();
  });

  it('segments primary-scheme cindy:// links (bare + markdown, mixed with legacy)', () => {
    const cindySession = 'cindy://session/ee59672a-5591-48a7-a44d-aa97e3808c64';
    const cindyProject = 'cindy://project/%2Ftmp%2Fx';
    expect(segmentPastedContent(`看 ${cindySession} 和 [主仓](${cindyProject})`)).toEqual([
      { kind: 'text', text: '看 ' },
      { kind: 'session', href: cindySession, label: null },
      { kind: 'text', text: ' 和 ' },
      { kind: 'project', href: cindyProject, label: '主仓' },
    ]);
    expect(segmentPastedContent(`${SESSION_URL} 与 ${cindySession}`)).toEqual([
      { kind: 'session', href: SESSION_URL, label: null },
      { kind: 'text', text: ' 与 ' },
      { kind: 'session', href: cindySession, label: null },
    ]);
    expect(segmentPastedContent('cindy://session/')).toBeNull();
    expect(segmentPastedContent('cindy://other/foo')).toBeNull();
  });

  it('rejects legacy project links with raw delimiters instead of prefix-matching (review P2)', () => {
    expect(segmentPastedContent('xdt-maker://project/%2Ftmp%2Ffoo(copy)')).toBeNull();
    expect(segmentPastedContent("xdt-maker://project/%2FJohn's%20Repo")).toBeNull();
  });

  it('still matches a bare project link wrapped in prose parentheses', () => {
    expect(segmentPastedContent(`(${PROJECT_URL})`)).toEqual([
      { kind: 'text', text: '(' },
      { kind: 'project', href: PROJECT_URL, label: null },
      { kind: 'text', text: ')' },
    ]);
  });
});

describe('segmentPastedContent — path candidates', () => {
  it('keeps paths embedded in prose as literal text', () => {
    const inPath = `${WORKDIR}/apps/desktop/src/main.ts`;
    expect(
      segmentPastedContent(`报错在 ${inPath} 附近,系统文件 /etc/hosts 无关`, {
        workingDir: WORKDIR,
      }),
    ).toBeNull();
  });

  it('keeps multiline terminal output containing a Windows workspace path unchanged', () => {
    const script = 'C:\\Code\\XDMaker\\scripts\\build.sh';
    const output = `running build\n/bin/bash: ${script}: No such file or directory\nexit 127`;
    expect(segmentPastedContent(output, { workingDir: WIN_WORKDIR })).toBeNull();
  });

  it('emits a path segment when the entire paste is one workspace path', () => {
    const inPath = `${WORKDIR}/apps/desktop/src/main.ts`;
    expect(segmentPastedContent(inPath, { workingDir: WORKDIR })).toEqual([
      { kind: 'path', path: inPath },
    ]);
    expect(segmentPastedContent(`  ${inPath}\n`, { workingDir: WORKDIR })).toEqual([
      { kind: 'text', text: '  ' },
      { kind: 'path', path: inPath },
      { kind: 'text', text: '\n' },
    ]);
  });

  it.each([
    [WORKDIR, `${WORKDIR}/apps/desktop`, '/'],
    [WORKDIR, `${WORKDIR}/apps/desktop`, '///'],
    [WIN_WORKDIR, 'C:\\Code\\XDMaker\\apps', '\\'],
    [WIN_WORKDIR, 'C:\\Code\\XDMaker\\apps', '\\\\'],
    [WIN_WORKDIR, 'c:/code/xdmaker/apps', '/'],
  ])('recognizes standalone directory paths for %s: %s%s', (workingDir, dir, suffix) => {
    expect(segmentPastedContent(`${dir}${suffix}`, { workingDir })).toEqual([
      { kind: 'path', path: dir },
    ]);
    expect(segmentPastedContent(` \t${dir}${suffix}\r\n`, { workingDir })).toEqual([
      { kind: 'text', text: ' \t' },
      { kind: 'path', path: dir },
      { kind: 'text', text: '\r\n' },
    ]);
    expect(segmentPastedContent(`${workingDir}${suffix}`, { workingDir })).toBeNull();
    expect(segmentPastedContent(`cd ${dir}${suffix}`, { workingDir })).toBeNull();
  });

  it.each(['/:12', ':12/', '/)', ')/', '/,', ',/'])('keeps directory diagnostic suffix %s literal', (suffix) => {
    expect(segmentPastedContent(`${WORKDIR}/apps${suffix}`, { workingDir: WORKDIR })).toBeNull();
  });

  it('does not treat the workingDir itself as a path segment', () => {
    expect(segmentPastedContent(`目录是 ${WORKDIR} 本体`, { workingDir: WORKDIR })).toBeNull();
  });

  it('does not treat the workingDir itself with a trailing separator as a path segment (review P2)', () => {
    expect(segmentPastedContent(`cd ${WORKDIR}/`, { workingDir: WORKDIR })).toBeNull();
  });

  it('does not upgrade a path used as part of a shell command', () => {
    const dir = `${WORKDIR}/apps/desktop`;
    expect(segmentPastedContent(`cd ${dir}/`, { workingDir: WORKDIR })).toBeNull();
  });

  it('keeps a path with diagnostic suffix and prose as literal text', () => {
    const p = `${WORKDIR}/src/index.ts`;
    expect(segmentPastedContent(`${p}:12:5 报错`, { workingDir: WORKDIR })).toBeNull();
  });

  it('recognizes paths with CJK dir / file names (review P2)', () => {
    const cjkPath = `${WORKDIR}/文档/需求说明.md`;
    expect(segmentPastedContent(cjkPath, { workingDir: WORKDIR })).toEqual([
      { kind: 'path', path: cjkPath },
    ]);
    expect(segmentPastedContent(`${cjkPath}，另外`, { workingDir: WORKDIR })).toBeNull();
  });

  it('matches Windows paths case-insensitively against the workingDir', () => {
    const winPath = 'c:\\code\\xdmaker\\Apps\\main.ts';
    expect(segmentPastedContent(winPath, { workingDir: WIN_WORKDIR })).toEqual([
      { kind: 'path', path: winPath },
    ]);
  });

  it('matches Windows slash-form paths against a backslash workingDir (review P2)', () => {
    const slashPath = 'C:/Code/XDMaker/src/a.ts';
    expect(segmentPastedContent(slashPath, { workingDir: WIN_WORKDIR })).toEqual([
      { kind: 'path', path: slashPath },
    ]);
    expect(toWorkdirRelativePath(slashPath, WIN_WORKDIR)).toBe('src/a.ts');
  });

  it('skips path detection when workingDir is absent from the text (fast path)', () => {
    expect(segmentPastedContent('/some/other/root/file.ts', { workingDir: WORKDIR })).toBeNull();
  });

  it('keeps paths literal while still converting deep links in the same paste', () => {
    const p = `${WORKDIR}/README.md`;
    expect(
      segmentPastedContent(`${SESSION_URL} 里改了 ${p}`, { workingDir: WORKDIR }),
    ).toEqual([
      { kind: 'session', href: SESSION_URL, label: null },
      { kind: 'text', text: ` 里改了 ${p}` },
    ]);
  });
});

describe('trimPathCandidate / toWorkdirRelativePath', () => {
  it('trims line suffixes, punctuation and closing brackets', () => {
    expect(trimPathCandidate('/a/b.ts:12')).toBe('/a/b.ts');
    expect(trimPathCandidate('/a/b.ts:12:5')).toBe('/a/b.ts');
    expect(trimPathCandidate('/a/b.ts,')).toBe('/a/b.ts');
    expect(trimPathCandidate('/a/b.ts)')).toBe('/a/b.ts');
  });

  it('trims interleaved line suffixes and punctuation to a fixpoint (review P2)', () => {
    expect(trimPathCandidate('/a/b.ts:12,')).toBe('/a/b.ts');
    expect(trimPathCandidate('/a/b.ts:12:5.')).toBe('/a/b.ts');
    expect(trimPathCandidate('/a/b.ts:12),')).toBe('/a/b.ts');
    expect(trimPathCandidate('/a/b.ts:12:5):')).toBe('/a/b.ts');
  });

  it('trims trailing path separators (review P2)', () => {
    expect(trimPathCandidate('/a/b/')).toBe('/a/b');
    expect(trimPathCandidate('C:\\Code\\XDMaker\\apps\\')).toBe('C:\\Code\\XDMaker\\apps');
    expect(trimPathCandidate('/a/b/.')).toBe('/a/b');
  });

  it('converts to workdir-relative with forward slashes', () => {
    expect(toWorkdirRelativePath(`${WORKDIR}/apps/desktop/main.ts`, WORKDIR)).toBe(
      'apps/desktop/main.ts',
    );
    expect(toWorkdirRelativePath('C:\\Code\\XDMaker\\apps\\main.ts', WIN_WORKDIR)).toBe(
      'apps/main.ts',
    );
  });
});

describe('pastedProjectChipAttrs / serializeProjectChipText', () => {
  it('uses the explicit label as titled, else the dir basename untitled', () => {
    expect(pastedProjectChipAttrs({ kind: 'project', href: PROJECT_URL, label: '主仓' })).toEqual({
      kind: 'project',
      label: '主仓',
      path: PROJECT_URL,
      titled: true,
    });
    expect(pastedProjectChipAttrs({ kind: 'project', href: PROJECT_URL, label: null })).toEqual({
      kind: 'project',
      label: 'xdt-maker',
      path: PROJECT_URL,
      titled: false,
    });
  });

  it('serializes titled chips to markdown links and untitled to the bare href', () => {
    expect(
      serializeProjectChipText({ kind: 'project', label: '主仓', path: PROJECT_URL, titled: true }),
    ).toBe(`[主仓](${PROJECT_URL})`);
    expect(
      serializeProjectChipText({ kind: 'project', label: 'xdt-maker', path: PROJECT_URL, titled: false }),
    ).toBe(PROJECT_URL);
  });
});
