// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import {
  MarkdownRenderer,
  normalizeMarkdownRendererContent,
  readMessageBlocks,
} from '../MarkdownRenderer';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

const MULTILINE_JSON_OBJECT = '{\n  "text": "partial",\n  "id": 7\n}';
const MULTILINE_JSON_ARRAY = '[\n  {\n    "big": 1234567890123456789,\n    "price": 1.10\n  }\n]';

describe('raw multiline JSON rendering in MarkdownRenderer', () => {
  it('renders raw multiline JSON object as a preformatted JSON code block preserving newlines and indentation', () => {
    const { container } = render(
      <Tooltip.Provider>
        <MarkdownRenderer workingDir="" content={MULTILINE_JSON_OBJECT} />
      </Tooltip.Provider>,
    );

    const pre = container.querySelector('pre');
    const code = container.querySelector('pre code');
    expect(pre).not.toBeNull();
    expect(code).not.toBeNull();
    expect(pre?.classList.contains('whitespace-pre-wrap')).toBe(true);
    expect(code?.classList.contains('language-json')).toBe(true);
    expect(code?.textContent).toBe(`${MULTILINE_JSON_OBJECT}\n`);
    expect(container.querySelector('p')).toBeNull();
  });

  it('preserves raw array indentation, big integers, trailing decimal zeros, CRLF, math delimiters, and backticks', () => {
    const withSpecialContent = [
      '{',
      '  "big": 1234567890123456789,',
      '  "decimal": 1.10,',
      '  "formula": "\\\\[a + b\\\\] $$100$$",',
      '  "fence": "```json\\\\n{}```"',
      '}',
    ].join('\r\n');
    const expectedNormalized = withSpecialContent.replace(/\r\n/g, '\n');

    expect(normalizeMarkdownRendererContent(MULTILINE_JSON_ARRAY)).toBe(
      `\`\`\`json\n${MULTILINE_JSON_ARRAY}\n\`\`\``,
    );

    const wrapped = normalizeMarkdownRendererContent(withSpecialContent);
    expect(wrapped.startsWith('````json\n')).toBe(true);
    expect(wrapped.endsWith('\n````')).toBe(true);

    const { container } = render(
      <Tooltip.Provider>
        <MarkdownRenderer workingDir="" content={withSpecialContent} />
      </Tooltip.Provider>,
    );
    const code = container.querySelector('pre code');
    expect(code?.textContent).toBe(`${expectedNormalized}\n`);
  });

  it('keeps single-line values, already-fenced JSON, mixed prose, invalid JSON, and preserveLineCount unchanged', () => {
    const unchangedCases = [
      '1234567890123456789',
      '1.10',
      '"hello"',
      '{"text": "partial", "id": 7}',
      '{"text": "partial", "id": 7}\n',
      '```json\n{\n  "text": "partial"\n}\n```',
      'Payload:\n{\n  "text": "partial",\n  "id": 7\n}',
      '{\n  "text": "partial",\n  "id":',
    ];

    for (const sample of unchangedCases) {
      expect(normalizeMarkdownRendererContent(sample)).toBe(sample);
    }

    expect(normalizeMarkdownRendererContent(MULTILINE_JSON_OBJECT, true)).toBe(
      MULTILINE_JSON_OBJECT,
    );
  });

  it('aligns readMessageBlocks with normalized raw multiline JSON code block', () => {
    const blocks = readMessageBlocks(MULTILINE_JSON_OBJECT, true);
    expect(blocks).toEqual([
      {
        id: '0.0',
        kind: 'code',
        text: MULTILINE_JSON_OBJECT,
      },
    ]);
  });
});
