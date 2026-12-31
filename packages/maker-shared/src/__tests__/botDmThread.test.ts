import { describe, expect, it } from 'vitest';

import { compareDmTopics, type DmTopicOrder } from '../botDmThread.js';

type Topic = DmTopicOrder & { id: string };

const topic = (id: string, extra: Partial<DmTopicOrder> = {}): Topic => ({ id, unread: false, at: 0, ...extra });
const order = (...topics: Topic[]) => [...topics].sort(compareDmTopics).map(({ id }) => id);

describe('compareDmTopics', () => {
  it('keeps unread topics first and then the latest activity when nothing is pinned', () => {
    expect(order(
      topic('read-old', { at: 1 }),
      topic('unread-old', { at: 2, unread: true }),
      topic('read-new', { at: 9 }),
      topic('unread-new', { at: 5, unread: true }),
    )).toEqual(['unread-new', 'unread-old', 'read-new', 'read-old']);
  });

  it('puts read pinned topics before unread ones and the latest pin first', () => {
    expect(order(
      topic('unread', { at: 9, unread: true }),
      topic('pinned-first', { at: 1, pinnedAt: '2026-12-01T00:00:00.000Z' }),
      topic('pinned-last', { at: 0, pinnedAt: '2026-12-02T00:00:00.000Z' }),
    )).toEqual(['pinned-last', 'pinned-first', 'unread']);
  });

  it('never moves a pinned topic for a new message', () => {
    const pins = (at: number, unread: boolean) => order(
      topic('first', { at, unread, pinnedAt: '2026-12-01T00:00:00.000Z' }),
      topic('second', { at: 0, pinnedAt: '2026-12-02T00:00:00.000Z' }),
    );
    expect(pins(0, false)).toEqual(['second', 'first']);
    expect(pins(99, true)).toEqual(['second', 'first']);
  });

  it('keeps topics without any time last', () => {
    expect(order(topic('none', { at: -Infinity }), topic('none-too', { at: -Infinity }), topic('dated', { at: 1 })))
      .toEqual(['dated', 'none', 'none-too']);
  });
});
