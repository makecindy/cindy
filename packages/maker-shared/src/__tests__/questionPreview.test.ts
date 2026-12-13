import { describe, expect, it } from 'vitest';
import { formatQuotesForSend } from '../chatQuotes';
import { NAV_RAIL_PROMPT_MAX_CHARS, promptPreviewLine } from '../questionPreview';

describe('promptPreviewLine', () => {
  it('takes the same preview from long single-line and multiline questions', () => {
    const row = 'hello\tworld   ';
    const expected = 'hello world '.repeat(20).slice(0, NAV_RAIL_PROMPT_MAX_CHARS);
    expect(promptPreviewLine(row.repeat(20_000), true)).toBe(expected);
    expect(promptPreviewLine((row + '\n').repeat(20_000), true)).toBe(expected);
    expect(promptPreviewLine('长'.repeat(20_000), true)).toBe('长'.repeat(NAV_RAIL_PROMPT_MAX_CHARS));
  });

  it('counts the joining space when the next word crosses the limit', () => {
    const prefix = 'x'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 1);
    expect(promptPreviewLine(prefix + '\n> quote\n  next', true)).toBe(prefix + ' ');
  });

  it('skips quoted lines and preserves internal whitespace for other senders', () => {
    const text = '\n  > quote\r\n  第一问\t  你好 \r\n > another\n第二问';
    expect(promptPreviewLine(text)).toBe('第一问\t  你好');
    expect(promptPreviewLine(text, true)).toBe('第一问 你好 第二问');
  });

  it('keeps the first quoted line as fallback without showing composer markers', () => {
    const text = formatQuotesForSend([{ text: 'a   b\nc' }], '');
    expect(promptPreviewLine(text)).toBe('a   b');
    expect(promptPreviewLine(text, true)).toBe('a b');
    expect(promptPreviewLine('>\n> later', true)).toBe('');
  });
});
