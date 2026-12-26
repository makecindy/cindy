import { describe, expect, it } from 'vitest';
import { chatReplyQuoteExcerpt, readChatReplyQuote } from '../chatReplyQuote';

describe('chatReplyQuoteExcerpt', () => {
  it('omits an emoji split by the excerpt limit after normalizing whitespace', () => {
    const prefix = `a ${'b'.repeat(276)}`;

    expect(chatReplyQuoteExcerpt(` \na\t${'b'.repeat(276)}😀x \n`)).toBe(`${prefix}…`);
  });

  it('keeps an emoji that fits before the ellipsis', () => {
    const prefix = `${'a'.repeat(277)}😀`;

    expect(chatReplyQuoteExcerpt(`${prefix}xy`)).toBe(`${prefix}…`);
  });

  it('keeps an excerpt that fits exactly, including its last emoji', () => {
    const text = `${'a'.repeat(278)}😀`;

    expect(chatReplyQuoteExcerpt(text)).toBe(text);
  });
});

describe('readChatReplyQuote', () => {
  it('uses the same safe limit for a received quote', () => {
    const prefix = 'a'.repeat(278);

    expect(readChatReplyQuote({ clientId: 'message-1', role: 'user', excerpt: `${prefix}😀x` }))
      .toEqual({ clientId: 'message-1', role: 'user', excerpt: `${prefix}…` });
  });
});
