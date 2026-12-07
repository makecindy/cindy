/**
 * markdownOutline.test.ts
 *
 * 测试价值
 * - 生产入口与可观察结果：`extractMarkdownHeadings`、`stripInlineMarkdown`、`findActiveHeadingLine`；
 *   确保 Markdown 文档大纲提取的标题层级、清洗后文案、1-based 跳转行号与滚动高亮位置准确。
 * - Bug／规则依据：CommonMark ATX 标题与围栏代码块口径（对齐 `markdownFenceLines.ts`），
 *   防止代码注释 `# comment`、YAML frontmatter 或行内语法污染目录。
 * - 现有覆盖缺口：此前无 Markdown 大纲提取或活动标题二分定位逻辑与测试。
 * - 最小失败输入：含 YAML frontmatter + 未闭合 Python 围栏内 `# comment` + 含行内代码/链接标题的文档。
 * - tier：unit（纯 Node 逻辑，无 DOM 依赖）。
 */

import { describe, expect, it } from 'vitest';

import {
  MAX_OUTLINE_HEADINGS,
  extractMarkdownHeadings,
  findActiveHeadingLine,
  stripInlineMarkdown,
} from '../markdownOutline';

describe('stripInlineMarkdown', () => {
  it.each([
    ['plain heading', 'Plain Title', 'Plain Title'],
    ['trailing hashes', 'Section One ###  ', 'Section One'],
    ['links and images', '![icon](a.png) [API 规范](https://example.com) — [Ref][1]', 'icon API 规范 — Ref'],
    ['inline code preserves symbols', 'Use `foo_bar * baz` safely', 'Use foo_bar * baz safely'],
    ['bold italic strikethrough and html', '***Bold Italic*** ~~old~~ <span>tag</span>', 'Bold Italic old tag'],
    ['escaped punctuation', 'Step \\#1 \\*important\\*', 'Step #1 *important*'],
    ['empty after stripping', '   ###   ', ''],
  ])('cleans %s', (_label, input, expected) => {
    expect(stripInlineMarkdown(input)).toBe(expected);
  });
});

describe('extractMarkdownHeadings', () => {
  it('extracts ATX H1-H6 with 1-based lines across CRLF and skips empty or indented non-headings', () => {
    const md = [
      '# Title',
      '   ## Sub with `a_b` and [Link](https://cindy.app) ##',
      '    # indented code, not a heading',
      '###',
      '###### Deepest',
    ].join('\r\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: 'Title', line: 1 },
      { id: 'h-2', level: 2, text: 'Sub with a_b and Link', line: 2 },
      { id: 'h-5', level: 6, text: 'Deepest', line: 5 },
    ]);
  });

  it('skips YAML frontmatter closed by --- or ... without swallowing headings after a horizontal rule', () => {
    const withFrontmatter = [
      '---',
      'title: Demo',
      '# yaml comment',
      '---',
      '# Real Heading',
      '---',
      '## After Horizontal Rule',
    ].join('\n');

    expect(extractMarkdownHeadings(withFrontmatter)).toEqual([
      { id: 'h-5', level: 1, text: 'Real Heading', line: 5 },
      { id: 'h-7', level: 2, text: 'After Horizontal Rule', line: 7 },
    ]);

    const withDotCloser = ['---', '# ignored', '...', '# Visible'].join('\n');
    expect(extractMarkdownHeadings(withDotCloser)).toEqual([
      { id: 'h-4', level: 1, text: 'Visible', line: 4 },
    ]);
  });

  it('ignores headings inside backtick/tilde fenced blocks including unclosed fences', () => {
    const md = [
      '# Intro',
      '```python',
      '# python comment',
      '```',
      '~~~~markdown',
      '```',
      '## inside tilde fence',
      '~~~~',
      '## Real Section',
      '```bash',
      '# unclosed fence comment at EOF',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: 'Intro', line: 1 },
      { id: 'h-9', level: 2, text: 'Real Section', line: 9 },
    ]);
  });

  it('caps extracted headings at MAX_OUTLINE_HEADINGS', () => {
    const lines = Array.from({ length: MAX_OUTLINE_HEADINGS + 25 }, (_, i) => `## H${i + 1}`);
    const result = extractMarkdownHeadings(lines.join('\n'));
    expect(result).toHaveLength(MAX_OUTLINE_HEADINGS);
    expect(result[0]).toEqual({ id: 'h-1', level: 2, text: 'H1', line: 1 });
    expect(result[result.length - 1]?.line).toBe(MAX_OUTLINE_HEADINGS);
  });
});

describe('findActiveHeadingLine', () => {
  const headings = extractMarkdownHeadings(
    ['intro', '# First', 'body', '## Second', 'more', '### Third'].join('\n'),
  );

  it.each([
    ['null topLine falls back to first heading', null, 2],
    ['above first heading falls back to first heading', 1, 2],
    ['exact heading line selects that heading', 4, 4],
    ['between headings selects previous heading', 5, 4],
    ['at or past last heading selects last heading', 99, 6],
  ])('%s', (_label, topLine, expected) => {
    expect(findActiveHeadingLine(headings, topLine)).toBe(expected);
  });

  it('returns null for empty headings', () => {
    expect(findActiveHeadingLine([], 10)).toBeNull();
  });
});
