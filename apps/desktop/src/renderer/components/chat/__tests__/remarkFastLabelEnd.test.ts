// @vitest-environment node

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import remarkFastLabelEnd from '../remarkFastLabelEnd';
import { repairStreamingMarkdown } from '../repairStreamingMarkdown';

function renderWith(markdown: string, useGuard: boolean): string {
  const plugins = useGuard
    ? [[remarkGfm, { singleTilde: false }], remarkFastLabelEnd]
    : [[remarkGfm, { singleTilde: false }]];
  return renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: plugins as never }, markdown),
  );
}

describe('remarkFastLabelEnd', () => {
  it.each([
    ['inline link', 'Visit [Example](https://example.com) now.'],
    ['image', 'See ![Diagram](https://example.com/diagram.png "Title").'],
    ['full reference link', 'Read [Guide][g].\n\n[g]: https://example.com/guide'],
    ['collapsed reference link', 'Read [Guide][].\n\n[guide]: https://example.com/guide'],
    ['shortcut reference link', 'Read [Guide].\n\n[guide]: https://example.com/guide'],
    ['nested brackets with link', '[[inner](https://example.com/a)] and ![a [b](https://example.com/b)](https://example.com/i.png)'],
    ['gfm footnote', 'Fact[^fn].\n\n[^fn]: footnote details'],
    ['image bang before footnote', 'Note![^fn].\n\n[^fn]: footnote details'],
    ['escaped and code brackets', 'Escaped \\] and `]` and unmatched [open] then ]]]'],
    ['multiple undefined refs', '[a][b][c] and [d] plus ]]]'],
  ])('matches standard CommonMark/GFM output for %s', (_label, sample) => {
    expect(renderWith(sample, true)).toBe(renderWith(sample, false));
  });

  it('parses extreme unmatched bracket runs in linear time without freezing', () => {
    const cases = [
      ']'.repeat(50_000),
      ']('.repeat(20_000),
      'a]b'.repeat(10_000),
      '[unclosed' + ']'.repeat(50_000),
      '![unclosed' + ']'.repeat(50_000),
    ];

    for (const input of cases) {
      const start = performance.now();
      const html = renderWith(input, true);
      const elapsedMs = performance.now() - start;
      expect(html).toContain(']');
      expect(html.length).toBeGreaterThanOrEqual(input.length);
      expect(elapsedMs).toBeLessThan(1000);
    }
  });

  it('repairs extreme streaming trailing image/link markers in linear time', () => {
    const start = performance.now();
    const repaired = repairStreamingMarkdown('!['.repeat(50_000));
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
    expect(repaired.length).toBe(50_000 * 2 - 2);
  });
});
