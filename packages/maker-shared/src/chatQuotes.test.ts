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

describe('restoreEncodedChatQuotes with code fences', () => {
  const quote = formatQuotesForSend([{ text: 'alpha', sourcePath: 'a.ts', startLine: 3 }], '');
  const shown = stripChatQuoteMarkerLines(quote);

  it.each([
    ['backtick fence', '```md', '```'],
    ['indented tilde fence', '  ~~~~', '~~~~'],
    ['fence that is never closed', '```', ''],
  ])('leaves a quote unmarked when the edit moves it into a %s', (_name, open, close) => {
    const edited = [open, shown, close].join('\n').trimEnd();

    expect(restoreEncodedChatQuotes(quote, edited)).toEqual({ text: edited, quotesEncoded: false });
  });

  it('marks only the copy outside the fence when the same quote is on both sides', () => {
    const code = ['```', shown, '```'].join('\n');

    expect(restoreEncodedChatQuotes(quote, [code, shown].join('\n\n'))).toEqual({
      text: [code, quote].join('\n\n'),
      quotesEncoded: true,
    });
  });

  it.each([
    ['inside a closed fence', ['```', quote, '```', '', 'old body']],
    ['after a fence that is never closed', ['```', 'half typed', '', quote, '', 'old body']],
  ])('keeps a quote that was already %s when only the body changes', (_name, lines) => {
    const wire = lines.join('\n');
    const edited = stripChatQuoteMarkerLines(wire).replace('old body', 'new body');

    expect(restoreEncodedChatQuotes(wire, edited)).toEqual({
      text: wire.replace('old body', 'new body'),
      quotesEncoded: true,
    });
  });

  it('does not let the same hand-typed block inside a fence unmark the real quote', () => {
    const wire = [quote, ['```', shown, '```'].join('\n'), 'old body'].join('\n\n');
    const edited = stripChatQuoteMarkerLines(wire).replace('old body', 'new body');

    expect(restoreEncodedChatQuotes(wire, edited)).toEqual({
      text: wire.replace('old body', 'new body'),
      quotesEncoded: true,
    });
  });

  it('does not treat backticks inside a quote as the start of a fence', () => {
    const wire = formatQuotesForSend([{ text: '```ts\nconst x = 1;' }, { text: 'after' }], 'body');

    expect(restoreEncodedChatQuotes(wire, '> after\n\nbody')).toEqual({
      text: formatQuotesForSend([{ text: 'after' }], 'body'),
      quotesEncoded: true,
    });
  });
});

describe('restoreEncodedChatQuotes with a CRLF original message', () => {
  const quote = formatQuotesForSend([{ text: 'alpha', sourcePath: 'a.ts', startLine: 3 }], '');
  const shown = stripChatQuoteMarkerLines(quote);
  const otherQuote = formatQuotesForSend([{ text: 'beta', sourcePath: 'b.ts', startLine: 4 }], '');
  const otherShown = stripChatQuoteMarkerLines(otherQuote);
  const unclosed = ['```md', 'half typed', ''];
  const nested = ['````md', '```', 'inner code', '```'];
  const code = ['```', 'code', '```', ''];

  const cases = [
    {
      name: 'a quote outside any fence',
      original: [quote, '', 'old body'],
      edited: [shown, '', 'new body'],
      restored: [quote, '', 'new body'],
    },
    {
      name: 'a quote already inside a closed fence',
      original: ['```md', quote, '```', '', 'old body'],
      edited: ['```md', shown, '```', '', 'new body'],
      restored: ['```md', quote, '```', '', 'new body'],
    },
    {
      name: 'a quote already after an unclosed fence',
      original: [...unclosed, quote, '', 'old body'],
      edited: [...unclosed, shown, '', 'new body'],
      restored: [...unclosed, quote, '', 'new body'],
    },
    {
      name: 'a copy added inside a fence before the real quote',
      original: [quote, '', 'old body'],
      edited: ['```md', shown, '```', '', shown, '', 'new body'],
      restored: ['```md', shown, '```', '', quote, '', 'new body'],
    },
    {
      name: 'a real quote followed by a fence holding another quote',
      original: [quote, '', 'old body'],
      edited: [shown, '', '```md', otherShown, '```', '', 'new body'],
      restored: [quote, '', '```md', otherShown, '```', '', 'new body'],
    },
    {
      name: 'repeated quotes followed by a different quote',
      original: [quote, '', quote, '', otherQuote, '', 'old body'],
      edited: [shown, '', shown, '', otherShown, '', 'new body'],
      restored: [quote, '', quote, '', otherQuote, '', 'new body'],
    },
    {
      name: 'one of two identical quotes moved into a fence',
      original: [quote, '', quote, '', 'old body'],
      edited: [shown, '```md', shown, '```', '', 'new body'],
      restored: [quote, '```md', shown, '```', '', 'new body'],
    },
    {
      name: 'a quote inside a longer fence that contains a shorter one',
      original: [...nested, quote, '````', '', 'old body'],
      edited: [...nested, shown, '````', '', 'new body'],
      restored: [...nested, quote, '````', '', 'new body'],
    },
    {
      name: 'a quote after a closed fence',
      original: [...code, quote, '', 'old body'],
      edited: [...code, shown, '', 'new body'],
      restored: [...code, quote, '', 'new body'],
    },
  ];

  describe.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('and %s edited text', (_name, eol) => {
    const join = (parts: readonly string[], lineEnd: string) => parts.join('\n').split('\n').join(lineEnd);

    it.each(cases)('restores $name using the edited line endings', ({ original, edited, restored }) => {
      expect(restoreEncodedChatQuotes(join(original, '\r\n'), join(edited, eol))).toEqual({
        text: join(restored, eol),
        quotesEncoded: true,
      });
    });

    it('leaves a quote unmarked when the edit moves it into a fence', () => {
      const edited = join(['```md', shown, '```', '', 'new body'], eol);

      expect(restoreEncodedChatQuotes(join([quote, '', 'old body'], '\r\n'), edited)).toEqual({
        text: edited,
        quotesEncoded: false,
      });
    });
  });
});
