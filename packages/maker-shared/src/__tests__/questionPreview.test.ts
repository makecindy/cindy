import { describe, expect, it, vi } from 'vitest';
import { formatQuotesForSend } from '../chatQuotes';
import { classifyAskUserCard } from '../interaction';
import {
  answeredQuestionPreview,
  NAV_RAIL_PROMPT_MAX_CHARS,
  parseOrcaCommunicationContent,
  promptPreviewLine,
} from '../questionPreview';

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

  it('does not split a surrogate pair or continue onto another line after truncation', () => {
    const prefix = 'x'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 1);
    expect(promptPreviewLine(`${prefix}😀\nnext`, true)).toBe(prefix);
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

describe('answeredQuestionPreview', () => {
  it('does not split a surrogate pair at the UTF-16 limit', () => {
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [{ id: 'answer', question: 'Answer?' }],
      answers: { answer: 'x'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 1) + '😀' },
    });
    expect(answeredQuestionPreview(classification, 0)?.preview)
      .toBe('x'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 1));
  });
});

describe('parseOrcaCommunicationContent', () => {
  it.each(['讨论 {"orcaSource":"lead"}', '', '  ', '[]', ' [1]', '42', 'true', 'false', 'null', '"text"'])(
    'returns null without parsing non-object input %j',
    (content) => {
      const parse = vi.spyOn(JSON, 'parse');
      try {
        const result = parseOrcaCommunicationContent(content);
        expect(parse).not.toHaveBeenCalled();
        expect(result).toBeNull();
      } finally {
        parse.mockRestore();
      }
    },
  );

  it.each(['lead', 'worker'])('accepts %s messages with JSON whitespace', (orcaSource) => {
    const payload = { orcaSource, content: '回答' };
    const json = JSON.stringify(payload);
    expect(parseOrcaCommunicationContent(json)).toEqual(payload);
    expect(parseOrcaCommunicationContent(' \t\r\n' + json)).toEqual(payload);
  });

  it.each([
    '\uFEFF{"orcaSource":"lead","content":"ok"}',
    '\u00A0{"orcaSource":"worker","content":"ok"}',
    '{"orcaSource":"lead"}',
    '{"orcaSource":"other","content":"ok"}',
    '{"orcaSource":"worker","content":1}',
    '{bad',
  ])('rejects invalid messages %j', (content) => {
    expect(parseOrcaCommunicationContent(content)).toBeNull();
  });
});
