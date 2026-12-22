import { colorRegistry } from '../themes/color-registry';
import '../themes/colors';

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDiffText } from '../components/chat/MarkdownDiffBlock';

const rendererPath = resolve(
  __dirname,
  '..',
  'components',
  'chat',
  'MarkdownRenderer.tsx',
);
const diffBlockPath = resolve(
  __dirname,
  '..',
  'components',
  'chat',
  'MarkdownDiffBlock.tsx',
);
const colorsPath = resolve(__dirname, '..', 'themes', 'colors.ts');
const globalsPath = resolve(__dirname, '..', 'styles', 'globals.css');

const rendererSrc = readFileSync(rendererPath, 'utf8');
const diffBlockSrc = readFileSync(diffBlockPath, 'utf8');
const colorsSrc = readFileSync(colorsPath, 'utf8');
const globalsSrc = readFileSync(globalsPath, 'utf8');

function registeredColorBlock(name: string) {
  const entry = colorRegistry.getColors().find(color => color.id === name);
  expect(entry, `registerColor('${name}') not found`).toBeTruthy();
  return entry!.defaults;
}

describe('F1 — theme tokens use GitHub-standard diff foregrounds', () => {
  it(':root light --diff-add-fg = #22863a', () => {
    expect(registeredColorBlock('diff-add-fg')).toMatchObject({ light: '#22863a' });
  });

  it(':root light --diff-del-fg = #b31d28', () => {
    expect(registeredColorBlock('diff-del-fg')).toMatchObject({ light: '#b31d28' });
  });

  it('.dark --diff-add-fg = #7ee787', () => {
    expect(registeredColorBlock('diff-add-fg')).toMatchObject({ dark: '#7ee787' });
  });

  it('.dark --diff-del-fg = #ff7b72', () => {
    expect(registeredColorBlock('diff-del-fg')).toMatchObject({ dark: '#ff7b72' });
  });

  it('backgrounds use GitHub-standard red/green for full-row fill', () => {
    expect(registeredColorBlock('diff-add-bg')).toMatchObject({ light: '#f0fff4' });
    expect(registeredColorBlock('diff-del-bg')).toMatchObject({ light: '#ffeef0' });
    expect(registeredColorBlock('diff-add-bg')).toMatchObject({ dark: '#033a16' });
    expect(registeredColorBlock('diff-del-bg')).toMatchObject({ dark: '#67060c' });
    expect(registeredColorBlock('diff-line-num')).toMatchObject({ light: 'var(--text-tertiary-stone)' });
    expect(registeredColorBlock('diff-line-num')).toMatchObject({ dark: 'var(--text-tertiary-stone)' });
  });

  it('hljs-addition / hljs-deletion are display:block so backgrounds reach the right edge', () => {
    expect(globalsSrc).toMatch(
      /\.hljs-addition\s*,\s*\.hljs-deletion\s*\{\s*display:\s*block;?\s*\}/,
    );
  });

  it('does NOT leave the old grayscale values for --diff-add-fg/--diff-del-fg', () => {
    const addFgBlock = registeredColorBlock('diff-add-fg');
    const delFgBlock = registeredColorBlock('diff-del-fg');

    expect(Object.values(addFgBlock)).not.toContain('#262626');
    expect(Object.values(addFgBlock)).not.toContain('#d4d4d4');
    expect(Object.values(delFgBlock)).not.toContain('#737373');
  });
});

describe('F2 — MarkdownDiffBlock renders the three-column diff skeleton', () => {
  it('outer container uses --msg-code-block-bg/border (matches DiffView shell)', () => {
    expect(diffBlockSrc).toMatch(/border-\[var\(--msg-code-block-border\)\]/);
    expect(diffBlockSrc).toMatch(/bg-\[var\(--msg-code-block-bg\)\]/);
  });

  it('row uses flex min-h-[20px] and conditional add/del backgrounds', () => {
    expect(diffBlockSrc).toMatch(/flex min-h-\[20px\]/);
    expect(diffBlockSrc).toMatch(/bg-\[var\(--diff-del-bg\)\]/);
    expect(diffBlockSrc).toMatch(/bg-\[var\(--diff-add-bg\)\]/);
  });

  it('line-number gutter uses --diff-line-num and minWidth gutterWidth+3 ch', () => {
    expect(diffBlockSrc).toMatch(/text-\[var\(--diff-line-num\)\]/);
    expect(diffBlockSrc).toMatch(/minWidth:\s*`\$\{gutterWidth\s*\+\s*3\}ch`/);
  });

  it('symbol column writes "+" / "-" / " " and uses add/del foreground tokens', () => {
    expect(diffBlockSrc).toMatch(/text-\[var\(--diff-del-fg\)\]/);
    expect(diffBlockSrc).toMatch(/text-\[var\(--diff-add-fg\)\]/);
    expect(diffBlockSrc).toMatch(/'-'\s*:\s*line\.type === 'add'\s*\?\s*'\+'\s*:\s*' '/);
  });

  it('content column uses whitespace-pre so leading whitespace is preserved', () => {
    expect(diffBlockSrc).toMatch(/whitespace-pre/);
  });
});

describe('F3 — MarkdownRenderer routes ```diff to MarkdownDiffBlock', () => {
  it('imports MarkdownDiffBlock', () => {
    expect(rendererSrc).toMatch(
      /import\s*\{\s*MarkdownDiffBlock\s*\}\s*from\s*['"]\.\/MarkdownDiffBlock['"]/,
    );
  });

  it('exports a `pre` renderer that returns <MarkdownDiffBlock raw=...> for diff blocks', () => {
    expect(rendererSrc).toMatch(/<MarkdownDiffBlock\s+raw=\{raw\}\s*\/>/);
  });

  it('uses isDiffCodeChild to detect language-diff', () => {
    expect(rendererSrc).toMatch(/isDiffCodeChild\s*\(\s*firstChild\s*\)/);
  });

  it('detector regex matches both `language-diff` and bare `diff` className', () => {
    const match = rendererSrc.match(/return\s+(\/.+\/)\.test\(className\)/);
    expect(match, 'isDiffCodeChild regex literal not found').toBeTruthy();
    const literal = match?.[1];
    if (!literal) throw new Error('isDiffCodeChild regex literal not found');
    const regex = new RegExp(literal.slice(1, literal.lastIndexOf('/')));
    expect(regex.test('language-diff hljs')).toBe(true);
    expect(regex.test('diff')).toBe(true);
    expect(regex.test('language-js hljs')).toBe(false);
    expect(regex.test('language-different')).toBe(false);
  });

  it('default pre fallthrough still renders <pre className=...> for non-diff blocks', () => {
    expect(rendererSrc).toMatch(/return\s+<CodeBlockPre\s+\{\.\.\.props\}>\{children\}<\/CodeBlockPre>/);
    expect(rendererSrc).toMatch(/function\s+CodeBlockPre[\s\S]*<pre[\s\S]*className=\{cn\(/);
    expect(rendererSrc).toMatch(/border-\[var\(--msg-code-block-border\)\]/);
  });
});

describe('F4 — inline code 分派判据', () => {
  it('inline 分支同时要求「非 fenced 结构」与「无 className」', () => {
    expect(rendererSrc).toMatch(
      /const\s+isFencedCode\s*=\s*node\?\.properties\?\.\[FENCED_CODE_PROP\]\s*!==\s*undefined/,
    );
    expect(rendererSrc).toMatch(/const\s+isInline\s*=\s*!isFencedCode\s*&&\s*!className/);
  });
});

describe('F5 — parseDiffText classification', () => {
  it.each(['---counter;', '----'])('keeps %s and +++counter; as real hunk changes', removed => {
    const out = parseDiffText(['--- a/file', '+++ b/file', '@@ -1 +1 @@', removed, '+++counter;'].join('\n'));
    expect(out.slice(3)).toEqual([
      { type: 'del', text: removed.slice(1), lineNum: 4 },
      { type: 'add', text: '++counter;', lineNum: 5 },
    ]);
  });

  it('classifies + / - / context lines correctly', () => {
    const out = parseDiffText('+ added\n- removed\n  ctx');
    expect(out).toEqual([
      { type: 'add', text: 'added', lineNum: 1 },
      { type: 'del', text: 'removed', lineNum: 2 },
      { type: 'ctx', text: '  ctx', lineNum: 3 },
    ]);
  });

  it('keeps +++ / --- / @@ hunk headers as ctx (no red/green color bleed)', () => {
    const out = parseDiffText('--- a/file.ts\n+++ b/file.ts\n@@ -1,3 +1,3 @@\n+x');
    expect(out[0].type).toBe('ctx');
    expect(out[0].text).toBe('--- a/file.ts');
    expect(out[1].type).toBe('ctx');
    expect(out[1].text).toBe('+++ b/file.ts');
    expect(out[2].type).toBe('ctx');
    expect(out[2].text).toBe('@@ -1,3 +1,3 @@');
    expect(out[3].type).toBe('add');
    expect(out[3].text).toBe('x');
  });

  it('removes only the patch marker inside a hunk and preserves code indentation', () => {
    const out = parseDiffText('@@ -1,2 +1,2 @@\n- x\n+  x\n \ty\n\\ No newline at end of file\n+ added');
    expect(out.map((line) => line.text)).toEqual([
      '@@ -1,2 +1,2 @@', ' x', '  x', '\ty', '\\ No newline at end of file', 'added',
    ]);
  });

  it('strips the conventional single space after + / - but preserves the rest', () => {
    expect(parseDiffText('+  two-leading-spaces')[0].text).toBe(' two-leading-spaces');
    expect(parseDiffText('+no-space')[0].text).toBe('no-space');
  });

  it('trims leading/trailing blank lines so the block starts on real content', () => {
    const out = parseDiffText('\n\n+ a\n- b\n\n');
    expect(out).toHaveLength(2);
    expect(out[0].text).toBe('a');
    expect(out[1].text).toBe('b');
  });
});
