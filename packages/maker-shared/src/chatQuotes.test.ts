import { describe, expect, it } from 'vitest';

import {
  formatQuotesForSend,
  parseChatQuoteSegments,
  restoreEncodedChatQuotes,
  stripChatQuoteMarkerLines,
} from './chatQuotes';

describe('restoreEncodedChatQuotes', () => {
  it('restores the quote marker when only the body text changes', () => {
    const wire = formatQuotesForSend(
      [{ text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10 }],
      'Please fix teh bug',
    );
    const editedVisible = stripChatQuoteMarkerLines(wire).replace('teh bug', 'the bug');

    const restored = restoreEncodedChatQuotes(wire, editedVisible);
    expect(restored.quotesEncoded).toBe(true);
    expect(restored.text).toBe(
      formatQuotesForSend(
        [{ text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10 }],
        'Please fix the bug',
      ),
    );
    expect(parseChatQuoteSegments(restored.text)).toEqual([
      {
        kind: 'quote',
        quote: { text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10, endLine: 10 },
      },
      { kind: 'text', text: 'Please fix the bug' },
    ]);
  });

  it('drops quote metadata and never re-adds a deleted quote', () => {
    const wire = formatQuotesForSend(
      [{ text: 'const x = 1;', sourcePath: 'src/app.ts', startLine: 10 }],
      'Please fix teh bug',
    );

    const restored = restoreEncodedChatQuotes(wire, 'Please fix the bug');
    expect(restored).toEqual({ text: 'Please fix the bug', quotesEncoded: false });
  });

  it('preserves only the surviving quote when one of two quotes is deleted', () => {
    const wire = formatQuotesForSend(
      [
        { text: 'first line', sourcePath: 'src/a.ts', startLine: 1 },
        { text: 'second line', sourcePath: 'src/b.ts', startLine: 2 },
      ],
      'body',
    );
    const editedVisible = '> second line\n> — source: src/b.ts#L2\n\nupdated body';

    const restored = restoreEncodedChatQuotes(wire, editedVisible);
    expect(restored.quotesEncoded).toBe(true);
    expect(restored.text).toBe(
      '> <!-- cindy-composer-quote -->\n> second line\n> — source: src/b.ts#L2\n\nupdated body',
    );
  });

  it('does not re-add a deleted duplicate quote when two identical quotes existed', () => {
    const wire = formatQuotesForSend(
      [{ text: 'same' }, { text: 'same' }],
      'body',
    );
    const editedVisible = '> same\n\nupdated body';

    const restored = restoreEncodedChatQuotes(wire, editedVisible);
    expect(restored.quotesEncoded).toBe(true);
    expect(restored.text).toBe('> <!-- cindy-composer-quote -->\n> same\n\nupdated body');
  });

  it('does not mark user-typed blockquotes or modified quote blocks', () => {
    const wire = formatQuotesForSend([{ text: 'original' }], 'body');

    const editedWithNewQuote = '> original\n\n> user markdown quote\n\nupdated body';
    const restored = restoreEncodedChatQuotes(wire, editedWithNewQuote);
    expect(restored.quotesEncoded).toBe(true);
    expect(restored.text).toBe(
      '> <!-- cindy-composer-quote -->\n> original\n\n> user markdown quote\n\nupdated body',
    );
    expect(parseChatQuoteSegments(restored.text)).toEqual([
      { kind: 'quote', quote: { text: 'original' } },
      { kind: 'text', text: '> user markdown quote\n\nupdated body' },
    ]);

    const extendedQuote = '> original\n> appended line\n\nupdated body';
    expect(restoreEncodedChatQuotes(wire, extendedQuote)).toEqual({
      text: extendedQuote,
      quotesEncoded: false,
    });
  });

  it('preserves legacy markerless leading quotes when intact and drops them when deleted', () => {
    const legacyWire = '> legacy quote\n\nold body';
    expect(restoreEncodedChatQuotes(legacyWire, '> legacy quote\n\nnew body')).toEqual({
      text: '> <!-- cindy-composer-quote -->\n> legacy quote\n\nnew body',
      quotesEncoded: true,
    });
    expect(restoreEncodedChatQuotes(legacyWire, 'new body')).toEqual({
      text: 'new body',
      quotesEncoded: false,
    });
  });

  it('keeps identical-text blocks as plain text when the original message also has a hand-typed copy while keeping other quotes', () => {
    const realA = formatQuotesForSend(
      [{ text: 'alpha', sourcePath: 'a.ts', startLine: 3 }],
      '',
    );
    const plainA = stripChatQuoteMarkerLines(realA);
    const realB = formatQuotesForSend(
      [{ text: 'beta', sourcePath: 'b.ts', startLine: 4 }],
      '',
    );
    const plainB = stripChatQuoteMarkerLines(realB);

    const wireOnlyA = `${plainA}\n\nbetween\n\n${realA}\n\nteh`;
    expect(restoreEncodedChatQuotes(wireOnlyA, `${plainA}\n\nbetween\n\n${plainA}\n\nthe`)).toEqual({
      text: `${plainA}\n\nbetween\n\n${plainA}\n\nthe`,
      quotesEncoded: false,
    });
    expect(restoreEncodedChatQuotes(wireOnlyA, `${plainA}\n\nbetween\n\nthe`)).toEqual({
      text: `${plainA}\n\nbetween\n\nthe`,
      quotesEncoded: false,
    });
    expect(
      restoreEncodedChatQuotes(wireOnlyA, `${plainA}\n\nbetween\n\n${plainA.replace('alpha', 'other')}\n\nthe`),
    ).toEqual({
      text: `${plainA}\n\nbetween\n\n${plainA.replace('alpha', 'other')}\n\nthe`,
      quotesEncoded: false,
    });

    const wireAAndB = `${plainA}\n\nbetween\n\n${realA}\n\n${realB}\n\nteh`;
    expect(
      restoreEncodedChatQuotes(wireAAndB, `${plainA}\n\nbetween\n\n${plainA}\n\n${plainB}\n\nthe`),
    ).toEqual({
      text: `${plainA}\n\nbetween\n\n${plainA}\n\n${realB}\n\nthe`,
      quotesEncoded: true,
    });
  });

  it('does not promote a newly typed duplicate block added before the quote during editing', () => {
    const realA = formatQuotesForSend(
      [{ text: 'alpha', sourcePath: 'a.ts', startLine: 3 }],
      'teh',
    );
    const plainA = stripChatQuoteMarkerLines(realA.slice(0, realA.lastIndexOf('\n\nteh')));
    const edited = `${plainA}\n\nbetween\n\n${plainA}\n\nthe`;

    expect(restoreEncodedChatQuotes(realA, edited)).toEqual({
      text: edited,
      quotesEncoded: false,
    });
  });

  it('preserves list-indented quotes and swapped quote order', () => {
    const indentedWire = [
      '- item',
      '  > <!-- cindy-composer-quote -->',
      '  > alpha',
      '  > — source: a.ts#L3',
      '',
      'teh',
    ].join('\n');
    const indentedEdited = stripChatQuoteMarkerLines(indentedWire).replace('teh', 'the');
    expect(restoreEncodedChatQuotes(indentedWire, indentedEdited)).toEqual({
      text: indentedWire.replace('teh', 'the'),
      quotesEncoded: true,
    });

    const a = formatQuotesForSend([{ text: 'alpha', sourcePath: 'a.ts', startLine: 3 }], '');
    const b = formatQuotesForSend([{ text: 'beta', sourcePath: 'b.ts', startLine: 4 }], '');
    const swapped = `${stripChatQuoteMarkerLines(b)}\n\n${stripChatQuoteMarkerLines(a)}\n\nthe`;
    expect(restoreEncodedChatQuotes(`${a}\n\n${b}\n\nteh`, swapped)).toEqual({
      text: `${b}\n\n${a}\n\nthe`,
      quotesEncoded: true,
    });
  });
});
