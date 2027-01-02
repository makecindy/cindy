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
});
