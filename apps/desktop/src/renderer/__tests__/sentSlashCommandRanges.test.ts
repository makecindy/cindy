import { describe, expect, it } from 'vitest';

import {
  buildSentInlineTokens,
  locateChatQuoteTextSegmentStarts,
  projectSentRanges,
} from '@/components/chat/UserMessage';
import { formatQuoteForSend, parseChatQuoteSegments } from '@/lib/chatQuotes';
import type { SlashCommandRange } from '@/lib/imageRef';

describe('sent slash command presentation ranges', () => {
  it('keeps both /git chips around an inline quote at their exact source positions', () => {
    const quote = formatQuoteForSend({ text: 'quoted selection' });
    const content = `/git before\n\n${quote}\n\n/git after`;
    const secondStart = content.lastIndexOf('/git');
    const ranges: SlashCommandRange[] = [
      { start: 0, end: 4 },
      { start: secondStart, end: secondStart + 4 },
    ];
    const segments = parseChatQuoteSegments(content);
    const starts = locateChatQuoteTextSegmentStarts(content, segments);
    const textSegments = segments
      .map((segment, index) => ({ segment, start: starts[index] }))
      .filter(
        (item): item is { segment: { kind: 'text'; text: string }; start: number } =>
          item.segment.kind === 'text' && item.start !== null,
      );

    expect(
      textSegments.map(({ segment, start }) =>
        buildSentInlineTokens(
          segment.text,
          [],
          projectSentRanges(ranges, start, segment.text.length),
        )
          .filter((token) => token.kind === 'slash')
          .map((token) => token.text),
      ),
    ).toEqual([['/git'], ['/git']]);
  });

  it('keeps a slash chip after a leading quote and inside ordinary prose', () => {
    const quote = formatQuoteForSend({ text: 'quoted selection' });
    const content = `${quote}\n\nreply /git here`;
    const start = content.indexOf('/git');
    const ranges = [{ start, end: start + 4 }];
    const segments = parseChatQuoteSegments(content);
    const starts = locateChatQuoteTextSegmentStarts(content, segments);
    const textIndex = segments.findIndex((segment) => segment.kind === 'text');
    const textSegment = segments[textIndex];

    expect(textSegment.kind).toBe('text');
    if (textSegment.kind !== 'text') return;
    expect(
      buildSentInlineTokens(
        textSegment.text,
        [],
        projectSentRanges(ranges, starts[textIndex], textSegment.text.length),
      ),
    ).toEqual([
      { kind: 'text', text: 'reply ' },
      { kind: 'slash', text: '/git' },
      { kind: 'text', text: ' here' },
    ]);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])(
    'keeps sent ranges on repeated body text after %s quotes',
    (_label, newline) => {
      const body = '/help payload';
      const quote = formatQuoteForSend({ text: [body, '', body].join('\n') }).replaceAll('\n', newline);
      const separator = newline.repeat(2);
      const content = [quote, body, quote, body].join(separator);
      const bodyStarts = [quote.length + separator.length, content.length - body.length];
      const pastes = bodyStarts.map(start => ({ start: start + 6, end: start + body.length, display: 'Pasted text' }));
      const commands = bodyStarts.map(start => ({ start, end: start + 5 }));
      const segments = parseChatQuoteSegments(content);
      const starts = locateChatQuoteTextSegmentStarts(content, segments);

      expect(segments.flatMap((segment, index) => segment.kind === 'quote' ? [] : [
        buildSentInlineTokens(
          segment.text,
          projectSentRanges(pastes, starts[index], segment.text.length),
          projectSentRanges(commands, starts[index], segment.text.length),
        ),
      ])).toEqual(bodyStarts.map(() => [
        { kind: 'slash', text: '/help' },
        { kind: 'text', text: ' ' },
        { kind: 'pasted', text: 'payload', display: 'Pasted text' },
      ]));
      expect(starts).toEqual([null, bodyStarts[0], null, bodyStarts[1]]);
    },
  );

  it('supports multiple lines and does not promote an unknown /foo without a range', () => {
    const content = 'prefix /git\n/help tail\n/foo';
    const ranges = [
      { start: content.indexOf('/git'), end: content.indexOf('/git') + 4 },
      { start: content.indexOf('/help'), end: content.indexOf('/help') + 5 },
    ];

    expect(
      buildSentInlineTokens(content, [], ranges).filter((token) => token.kind === 'slash'),
    ).toEqual([
      { kind: 'slash', text: '/git' },
      { kind: 'slash', text: '/help' },
    ]);
    expect(buildSentInlineTokens('/foo', [], [])).toEqual([{ kind: 'text', text: '/foo' }]);
  });
});
