// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  clearSessionHistoryHighlights,
  collectSessionHistoryMatches,
  paintSessionHistoryHighlights,
} from '../sessionHistoryMatches';

function renderMessage(html: string) {
  const message = document.createElement('article');
  message.dataset.messageClientId = 'message';
  message.innerHTML = html;
  document.body.append(message);
  for (const body of message.querySelectorAll<HTMLElement>('[data-selection-quote-body]')) {
    const rect = new DOMRect(0, 0, 320, 240);
    vi.spyOn(body, 'getClientRects').mockReturnValue(
      Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) }),
    );
  }
  return message;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('returns exact DOM Range offsets across inline nodes and decomposed accents', () => {
  const message = renderMessage(
    '<p data-selection-quote-body>🙂 CAFE&#x301;<strong style="display:inline"> No</strong>ir / café NOIR.</p>',
  );
  const body = message.querySelector('p')!;
  const ranges = collectSessionHistoryMatches(message, 'CAFÉ noir');
  expect(ranges.map((range) => range.toString())).toEqual(['CAFE\u0301 Noir', 'café NOIR']);
  expect(ranges[0].startContainer).toBe(body.firstChild);
  expect(ranges[0].startOffset).toBe(3);
  expect(ranges[0].endContainer).toBe(body.lastChild);
  expect(ranges[0].endOffset).toBe(2);
  expect(ranges[1].startOffset).toBe(5);
  expect(ranges[1].endOffset).toBe(14);
});

it('excludes hidden and folded text, controls, and content outside the message body', () => {
  const message = renderMessage([
    '<header>needle metadata</header>',
    '<div data-selection-quote-body>',
    '<p>needle visible</p>',
    '<p hidden>needle hidden</p>',
    '<p aria-hidden="true">needle decorative</p>',
    '<p style="display:none">needle CSS hidden</p>',
    '<button>needle action</button>',
    '<details><summary>Details</summary><p>needle folded</p></details>',
    '</div>',
    '<article data-message-client-id="another"><p data-selection-quote-body>needle nested</p></article>',
  ].join(''));
  const matchedText = () => collectSessionHistoryMatches(message, 'needle').map(
    (range) => range.startContainer.textContent,
  );
  expect(matchedText()).toEqual(['needle visible']);
  message.querySelector('details')!.open = true;
  expect(matchedText()).toEqual(['needle visible', 'needle folded']);
});

it.each(['', ' \t\n '])('does not collect body ranges for date-only search (%j)', (keyword) => {
  const message = renderMessage('<p data-selection-quote-body>needle visible</p>');
  expect(collectSessionHistoryMatches(message, keyword)).toEqual([]);
});

it('replaces and clears only this search’s highlight entries', () => {
  const message = renderMessage('<p data-selection-quote-body>needle and needle</p>');
  const ranges = collectSessionHistoryMatches(message, 'needle');
  const unrelated = new Set([document.createRange()]);
  const highlights = new Map([['unrelated', unrelated]]);
  vi.stubGlobal('CSS', { highlights });
  vi.stubGlobal('Highlight', Set);
  const names = ['history-all', 'history-active'] as const;

  paintSessionHistoryHighlights(names, ranges, 0);
  expect(Array.from(highlights.get(names[0])!)).toEqual(ranges);
  expect(Array.from(highlights.get(names[1])!)).toEqual([ranges[0]]);
  paintSessionHistoryHighlights(names, ranges, 1);
  expect(Array.from(highlights.get(names[1])!)).toEqual([ranges[1]]);
  expect(highlights.get('unrelated')).toBe(unrelated);
  clearSessionHistoryHighlights(names);
  expect(Array.from(highlights.keys())).toEqual(['unrelated']);
  expect(highlights.get('unrelated')).toBe(unrelated);
});
