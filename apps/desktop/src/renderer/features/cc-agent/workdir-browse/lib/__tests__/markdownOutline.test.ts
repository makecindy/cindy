import { describe, expect, it, vi } from 'vitest';

import {
  MAX_OUTLINE_HEADINGS,
  MAX_OUTLINE_HEADING_RAW_LENGTH,
  extractMarkdownHeadings,
  findActiveHeadingLine,
  stripInlineMarkdown,
} from '../markdownOutline';

describe('stripInlineMarkdown', () => {
  it.each([
    ['plain heading', 'Plain Title', 'Plain Title'],
    ['trailing hashes', 'Section One ###  ', 'Section One'],
    ['links and images', '![icon](a.png) [API 规范](https://example.com) — [Ref][1]', 'icon API 规范 — Ref'],
    ['nested image in link', '[![badge](b.png)](https://example.com)', 'badge'],
    ['inline code preserves symbols', 'Use `foo_bar * baz` safely', 'Use foo_bar * baz safely'],
    ['bold italic strikethrough and html', '***Bold Italic*** ~~old~~ <span>tag</span>', 'Bold Italic old tag'],
    ['inline html comment stripped', 'Before <!-- hidden --> After', 'Before After'],
    ['escaped punctuation and backticks', 'Step \\#1 \\*important\\* \\`raw\\`', 'Step #1 *important* `raw`'],
    ['escaped backtick before trailing backtick', 'Trailing \\``', 'Trailing ``'],
    ['escaped backtick before inline code', 'Mix \\``a_b` and `c_d`', 'Mix `a_b and c_d'],
    ['escaped backtick before double-backtick code span', 'Prefix \\```a ` b``', 'Prefix `a ` b'],
    ['escaped backslash before inline code', 'Slash \\\\`a_b`', 'Slash \\a_b'],
    ['backslash literal inside inline code', 'Keep `foo\\` intact', 'Keep foo\\ intact'],
    ['word-internal underscores preserved', 'foo_bar_baz and _em_', 'foo_bar_baz and em'],
    ['empty after stripping', '   ###   ', ''],
  ])('cleans %s', (_label, input, expected) => {
    expect(stripInlineMarkdown(input)).toBe(expected);
  });

  it('bounds single-heading cost on adversarial long unclosed syntax', () => {
    const adversarialInputs = [
      '['.repeat(200_000),
      '!['.repeat(100_000),
      '**a '.repeat(50_000),
      '`'.repeat(200_000),
      `<a${' '.repeat(200_000)}`,
      `${' '.repeat(200_000)}Trailing`,
    ];

    const startedAt = performance.now();
    for (const input of adversarialInputs) {
      const cleaned = stripInlineMarkdown(input);
      expect(cleaned.length).toBeLessThanOrEqual(MAX_OUTLINE_HEADING_RAW_LENGTH);
    }
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});

describe('extractMarkdownHeadings', () => {
  it.each(['- ', '* ', '> - ', '- * '])('bounds regex scanning for long repeated %j containers', (prefix) => {
    const source = [`${prefix.repeat(8_000)}x - -`, '## Visible', '### Next'].join('\n');
    const originalTest = RegExp.prototype.test;
    let testedCharacters = 0;
    const testSpy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, input) {
      testedCharacters += input.length;
      return originalTest.call(this, input);
    });
    let result;
    try {
      result = extractMarkdownHeadings(source);
    } finally {
      testSpy.mockRestore();
    }
    expect(result).toEqual([
      { id: 'h-2', level: 2, text: 'Visible', line: 2 },
      { id: 'h-3', level: 3, text: 'Next', line: 3 },
    ]);
    expect(testedCharacters).toBeLessThanOrEqual(source.length * 4);
  });

  it.each(['- - -', '*\t* *', '1. * * *', '> - - -'])('keeps %j thematic breaks out of list continuation state', (rule) => {
    const source = [rule, '  <!--', '## Hidden'].join('\n');
    expect(extractMarkdownHeadings(source)).toEqual([]);
  });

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

  it('keeps quoted angle brackets inside inline HTML attributes while extracting visible ATX heading text', () => {
    const md = [
      '## <span title="a > b">Hello</span> adjacent <em title=\'x < y\'>world</em>',
      '### <span title=\'c > d\'>Next</span> <strong title="e < f">section</strong>',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 2, text: 'Hello adjacent world', line: 1 },
      { id: 'h-2', level: 3, text: 'Next section', line: 2 },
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

  it('tracks fences opened on list-item or blockquote lines so subsequent top-level headings are preserved', () => {
    const md = [
      '# Guide',
      '',
      '- ```sh',
      '  # shell comment inside list fence',
      '  echo hi',
      '  ```',
      '',
      '## Installation',
      '',
      '1. ```ts',
      '   // code in ordered list',
      '   ```',
      '',
      '> ```python',
      '> # comment inside blockquote fence',
      '> ```',
      '',
      '## Usage',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: 'Guide', line: 1 },
      { id: 'h-8', level: 2, text: 'Installation', line: 8 },
      { id: 'h-18', level: 2, text: 'Usage', line: 18 },
    ]);
  });

  it('reparses a dedented matching fence as the start of a top-level code block', () => {
    const md = [
      '# 开场',
      '',
      '## 导览',
      '',
      '## 设置',
      '',
      '- ~~~sh',
      '  echo list',
      '',
      '~~~',
      '# 这里只是代码注释',
      'echo top',
      '~~~',
      '',
      '## 后续操作',
      '',
      '## 核对',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: '开场', line: 1 },
      { id: 'h-3', level: 2, text: '导览', line: 3 },
      { id: 'h-5', level: 2, text: '设置', line: 5 },
      { id: 'h-15', level: 2, text: '后续操作', line: 15 },
      { id: 'h-17', level: 2, text: '核对', line: 17 },
    ]);
  });

  it('resumes headings when an unclosed HTML comment leaves its list item', () => {
    const md = [
      '# 开场',
      '',
      '## 导览',
      '',
      '## 设置',
      '',
      '- <!-- 列表里未显式闭合的注释',
      '  注释文字',
      '',
      '## 安装',
      '',
      '## 验收',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: '开场', line: 1 },
      { id: 'h-3', level: 2, text: '导览', line: 3 },
      { id: 'h-5', level: 2, text: '设置', line: 5 },
      { id: 'h-10', level: 2, text: '安装', line: 10 },
      { id: 'h-12', level: 2, text: '验收', line: 12 },
    ]);
  });

  it('keeps an indented comment open across blank lines and preserves an unclosed top-level comment', () => {
    const md = [
      '- <!--',
      '',
      '  ## hidden inside list comment',
      '  -->',
      '  ~~~',
      '  ## hidden inside code',
      '  ~~~',
      '## Visible',
      '<!--',
      '',
      '## hidden at EOF',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-8', level: 2, text: 'Visible', line: 8 },
    ]);
  });

  it.each([
    ['list comment', '- item\n\n  <!--\n  comment\n\n## Visible\n\n## Next'],
    ['list fence', '1. item\n\n   ~~~\n   # hidden\n\n## Visible\n\n## Next'],
    ['nested list', '- outer\n  - inner\n    <!--\n    ## hidden\n  outer again\n## Visible\n\n## Next'],
    ['quoted list', '> - item\n>\n>   <!--\n>   ## hidden\n> outside\n## Visible\n\n## Next'],
  ])('ends a block opened on a continuation line of a %s', (_name, md) => {
    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-6', level: 2, text: 'Visible', line: 6 },
      { id: 'h-8', level: 2, text: 'Next', line: 8 },
    ]);
  });

  it('keeps a top-level comment open after a list ends', () => {
    expect(extractMarkdownHeadings('- item\noutside\n  <!--\n\n## Hidden')).toEqual([]);
  });

  it('skips HTML comments before recognizing fences and ignores comment markers inside real fences', () => {
    const md = [
      '# Guide',
      '',
      '<!--',
      '```md',
      '# commented heading',
      '-->',
      '',
      '<!-- ```sh -->',
      '## Installation',
      '',
      '```html',
      '<!-- unclosed comment inside code block',
      '```',
      '',
      '## Usage',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: 'Guide', line: 1 },
      { id: 'h-9', level: 2, text: 'Installation', line: 9 },
      { id: 'h-15', level: 2, text: 'Usage', line: 15 },
    ]);
  });

  it('scans adversarial fence-like lines with U+2028/U+2029 in linear time', () => {
    const crafted = [
      '# Start',
      `- ${'`'.repeat(64_000)}\u2028x`,
      `- ${'~'.repeat(64_000)}\u2029x`,
      '## After',
    ].join('\n');

    const startedAt = performance.now();
    const result = extractMarkdownHeadings(crafted);
    expect(performance.now() - startedAt).toBeLessThan(300);
    expect(result).toEqual([
      { id: 'h-1', level: 1, text: 'Start', line: 1 },
      { id: 'h-4', level: 2, text: 'After', line: 4 },
    ]);
  });

  it('caps extracted headings at MAX_OUTLINE_HEADINGS', () => {
    const lines = Array.from({ length: MAX_OUTLINE_HEADINGS + 25 }, (_, i) => `## H${i + 1}`);
    const result = extractMarkdownHeadings(lines.join('\n'));
    expect(result).toHaveLength(MAX_OUTLINE_HEADINGS);
    expect(result[0]).toEqual({ id: 'h-1', level: 2, text: 'H1', line: 1 });
    expect(result[result.length - 1]?.line).toBe(MAX_OUTLINE_HEADINGS);
  });

  it('extracts headings mixing escaped backticks and inline code without throwing', () => {
    const md = [
      '# Heading \\``',
      '## Mix \\``a_b` and `c_d`',
      '### Normal Section',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'h-1', level: 1, text: 'Heading ``', line: 1 },
      { id: 'h-2', level: 2, text: 'Mix `a_b and c_d', line: 2 },
      { id: 'h-3', level: 3, text: 'Normal Section', line: 3 },
    ]);
  });

  it('handles a crafted multi-hundred-kilobyte unclosed-bracket heading without dropping later headings', () => {
    const crafted = [`# ${'['.repeat(200_000)}`, '', '## Normal Follow-up'].join('\n');
    const startedAt = performance.now();
    const result = extractMarkdownHeadings(crafted);
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(result).toHaveLength(2);
    expect(result[0]?.line).toBe(1);
    expect(result[0]?.text.length).toBeLessThanOrEqual(MAX_OUTLINE_HEADING_RAW_LENGTH);
    expect(result[1]).toEqual({ id: 'h-3', level: 2, text: 'Normal Follow-up', line: 3 });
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
