import { describe, expect, it } from 'vitest';

import { deriveStableComposerHistory, projectComposerHistory } from '../composerHistoryProjection';

describe('projectComposerHistory', () => {
  it('skips message reads when only the composer rerenders', () => {
    let reads = 0;
    const messages = [
      {
        get role() {
          reads++;
          return 'user';
        },
        content: 'first',
      },
    ];
    const initial = projectComposerHistory(messages, { messages: undefined, entries: [] });
    expect(initial.entries).toEqual([{ content: 'first' }]);

    reads = 0;
    expect(projectComposerHistory(messages, initial)).toBe(initial);
    expect(reads).toBe(0);
  });

  it('refreshes same-length replacements and clears history when messages disappear', () => {
    const initial = projectComposerHistory(
      [{ role: 'user', content: 'first' }],
      { messages: undefined, entries: [] },
    );
    const updated = projectComposerHistory(
      [{ role: 'user', content: 'second', quotesEncoded: true }],
      initial,
    );
    expect(updated.entries).toEqual([{ content: 'second', quotesEncoded: true }]);
    expect(projectComposerHistory(undefined, updated).entries).toEqual([]);
  });
});

describe('deriveStableComposerHistory', () => {
  it('keeps the same array while only assistant streaming content changes', () => {
    const previous = deriveStableComposerHistory(
      [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'a' },
      ],
      [],
    );
    const next = deriveStableComposerHistory(
      [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'a growing response' },
      ],
      previous,
    );

    expect(next).toBe(previous);
  });

  it('returns a new newest-first projection when user rows change', () => {
    const previous = deriveStableComposerHistory([{ role: 'user', content: 'first' }], []);
    const next = deriveStableComposerHistory(
      [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second', quotesEncoded: true },
      ],
      previous,
    );

    expect(next).not.toBe(previous);
    expect(next).toEqual([{ content: 'second', quotesEncoded: true }, { content: 'first' }]);
  });

  it('preserves literalText metadata and refreshes when literalText changes on identical content', () => {
    const previous = deriveStableComposerHistory(
      [{ role: 'user', content: '/compact explain this command' }],
      [],
    );
    expect(previous).toEqual([{ content: '/compact explain this command' }]);

    const literal = deriveStableComposerHistory(
      [{ role: 'user', content: '/compact explain this command', literalText: true }],
      previous,
    );
    expect(literal).not.toBe(previous);
    expect(literal).toEqual([{ content: '/compact explain this command', literalText: true }]);

    const stable = deriveStableComposerHistory(
      [
        { role: 'user', content: '/compact explain this command', literalText: true },
        { role: 'assistant', content: 'done' },
      ],
      literal,
    );
    expect(stable).toBe(literal);
  });
});
