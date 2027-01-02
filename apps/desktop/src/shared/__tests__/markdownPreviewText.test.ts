import { describe, expect, it } from 'vitest';

import { markdownPreviewText, markdownTextPreview } from '../markdownPreviewText';

function buildSingleParagraphLog(lineCount: number, suffix = ''): string {
  const lines: string[] = [];
  for (let index = 0; index < lineCount; index += 1) {
    lines.push(
      `2026-12-18 10:34:08,${String(index % 1000).padStart(3, '0')} | INFO | func=createPlan_step_${index} | url=https://example.com/path_a/b_c?id=${index} | user=ops_${index}@example.com`,
    );
  }
  if (suffix) lines.push(suffix);
  return lines.join('\n');
}

describe('markdownPreviewText', () => {
  it('preserves GFM constructs and literal URLs without autolink quadratic stalls', () => {
    expect(
      markdownPreviewText(
        '| 项目 | 状态 |\n| --- | --- |\n| CI | ~~旧~~ **通过** |\n\n- [x] 访问 https://example.com/a_b_c 或 dev@example.com',
      ),
    ).toBe('项目 状态 CI 旧 通过 访问 https://example.com/a_b_c 或 dev@example.com');
  });

  it('keeps full unbounded output for large single-paragraph logs', () => {
    const tail = 'TAIL_SEARCH_MARKER_987654';
    const largeLog = buildSingleParagraphLog(1_600, tail);
    expect(largeLog.length).toBeGreaterThan(200_000);

    const plain = markdownPreviewText(largeLog);
    expect(plain.startsWith('2026-12-18 10:34:08,000 | INFO | func=createPlan_step_0')).toBe(true);
    expect(plain.endsWith(tail)).toBe(true);
  });

  it('bounds source parsing for oversized inputs when maxChars is requested', () => {
    const giantLog = buildSingleParagraphLog(
      8_000,
      '```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"late","kind":"text","props":{"text":"should not be reached"}}\n```',
    );
    expect(giantLog.length).toBeGreaterThan(1_000_000);

    const preview = markdownPreviewText(giantLog, { maxChars: 280 });
    expect(preview.startsWith('2026-12-18 10:34:08,000 | INFO | func=createPlan_step_0')).toBe(true);
    expect(preview).not.toContain('should not be reached');
    expect(preview.length).toBeLessThan(8_192);
  });

  it('expands past an initial invisible prefix within the bounded source window and respects surrogate pairs', () => {
    const withInvisiblePrefix = `摘要\n<!--${'x'.repeat(12_000)}-->\n正文 ${'z'.repeat(40_000)}`;
    const expanded = markdownTextPreview(withInvisiblePrefix, { maxChars: 140 });
    expect(expanded.startsWith('摘要 正文 zzz')).toBe(true);

    const emojiOnBoundary = `${'a'.repeat(4_095)}😀${'b'.repeat(40_000)}`;
    const bounded = markdownTextPreview(emojiOnBoundary, { maxChars: 280 });
    expect(bounded.isWellFormed()).toBe(true);
    expect(bounded.startsWith('a'.repeat(280))).toBe(true);
  });

  it('drops an unfinished data URI image cut by the bounded source window', () => {
    const dataUri = `![screenshot](data:image/png;base64,${'QUJD'.repeat(10_000)})`;
    const source = `前言 ${dataUri} 后记`;
    expect(source.length).toBeGreaterThan(32_768);

    const narrow = markdownTextPreview(source, { maxChars: 280 });
    expect(narrow).toBe('前言');

    const wide = markdownTextPreview(`前言 ${'x'.repeat(30_000)} ${dataUri}`, { maxChars: 5_000 });
    expect(wide).not.toContain('base64');
    expect(wide).not.toContain('![');
    expect(wide.startsWith('前言 xxx')).toBe(true);

    const richAnswer = markdownPreviewText(source, { maxChars: 280 });
    expect(richAnswer).not.toContain('base64');
  });

  it('keeps a link that closes before the source window ends', () => {
    const source = `[note](https://example.com/a) ${'b'.repeat(40_000)}`;
    const preview = markdownTextPreview(source, { maxChars: 280 });
    expect(preview.startsWith('note bbb')).toBe(true);
  });

  it('keeps literal link syntax inside inline code and fenced code when the source window cuts later text', () => {
    const filler = 'important '.repeat(5_000);
    const inlineCode = markdownTextPreview(`\`[label](\` ${filler}`, { maxChars: 280 });
    expect(inlineCode.startsWith('[label]( important important')).toBe(true);

    const fenced = markdownTextPreview(`\`\`\`\n[label](\n\`\`\`\n${filler}`, { maxChars: 280 });
    expect(fenced).toContain('[label](');
    expect(fenced).toContain('important important');

    const inlineCodeBeforeCut = markdownTextPreview(
      `\`[label](\` keep ![a](data:image/png;base64,${'QUJD'.repeat(10_000)}`,
      { maxChars: 280 },
    );
    expect(inlineCodeBeforeCut).toBe('[label]( keep');
  });

  it('keeps following text when the last destination opener already contains whitespace or a paragraph break', () => {
    const filler = 'word '.repeat(10_000);
    const withSpace = markdownTextPreview(`see [a](b ${filler}`, { maxChars: 280 });
    expect(withSpace.startsWith('see [a](b word word')).toBe(true);

    const withBreak = markdownTextPreview(`see [a](\n\nnext paragraph ${filler}`, { maxChars: 280 });
    expect(withBreak.startsWith('see [a]( next paragraph word word')).toBe(true);

    const withTitle = markdownTextPreview(`see [a](b "title" ${filler}`, { maxChars: 280 });
    expect(withTitle.startsWith('see [a](b "title" word')).toBe(true);
  });

  it('does not reach back across an already closed link when a stray destination opener ends the window', () => {
    const preview = markdownTextPreview(`[one](https://example.com) middle ](x ${'word '.repeat(10_000)}`, {
      maxChars: 280,
    });
    expect(preview.startsWith('one middle ](x word word')).toBe(true);

    const nested = markdownTextPreview(
      `[one](https://example.com) and [two](https://example.org/a(b)c) tail ![img](data:image/png;base64,${'QUJD'.repeat(10_000)}`,
      { maxChars: 280 },
    );
    expect(nested).toBe('one and two tail');
  });

  it('treats CRLF fences as fences and trims an image whose destination starts after whitespace', () => {
    const uri = `![a](data:image/png;base64,${'QUJD'.repeat(10_000)}`;
    const crlfFence = markdownTextPreview(`\`\`\`\r\n${uri}`, { maxChars: 280 });
    expect(crlfFence).toContain('![a](data:image/png;base64,QUJD');

    const spaced = markdownTextPreview(`前言 ![a]( data:image/png;base64,${'QUJD'.repeat(10_000)}`, { maxChars: 280 });
    expect(spaced).toBe('前言');
    const wrapped = markdownTextPreview(`前言 ![a](\ndata:image/png;base64,${'QUJD'.repeat(10_000)}`, { maxChars: 280 });
    expect(wrapped).toBe('前言');
  });

  it('keeps unfinished image syntax inside an unclosed fence and trims an image after a closed fence', () => {
    const uri = `![a](data:image/png;base64,${'QUJD'.repeat(10_000)}`;
    const insideFence = markdownTextPreview(`\`\`\`\n${uri}`, { maxChars: 280 });
    expect(insideFence).toContain('![a](data:image/png;base64,QUJD');

    const afterFence = markdownTextPreview(`\`\`\`\ncode\n\`\`\`\nafter ${uri}`, { maxChars: 280 });
    expect(afterFence).toBe('code after');
  });
});
