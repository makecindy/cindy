import { describe, expect, it, vi } from 'vitest';
import { createGroupMentionDismissals, groupMentionRevealDelta, hasReadableGroupMention } from '../botGroupMentions';

describe('personal group mentions', () => {
  it('requires sixty percent of the shorter of the original and visible timeline', () => {
    expect(hasReadableGroupMention(59, 100, 500)).toBe(false);
    expect(hasReadableGroupMention(60, 100, 500)).toBe(true);
    expect(hasReadableGroupMention(299, 1000, 500)).toBe(false);
    expect(hasReadableGroupMention(300, 1000, 500)).toBe(true);
    expect(hasReadableGroupMention(0, 0, 500)).toBe(false);
    expect(hasReadableGroupMention(0, 100, 0)).toBe(false);
  });

  it.each([
    ['inside', 140, 220, 0],
    ['exact edges', 100, 500, 0],
    ['top clipped', 74, 170, -26],
    ['bottom clipped', 430, 535, 35],
    ['above', -90, -10, -190],
    ['below', 610, 700, 200],
    ['oversized already covering viewport', 40, 640, 0],
    ['oversized above', -700, -100, -600],
    ['oversized below', 610, 1210, 510],
    ['oversized top clipped', -200, 400, -100],
    ['oversized bottom clipped', 200, 900, 100],
  ] as const)('moves only to the nearest equally readable position: %s', (_name, top, bottom, expected) => {
    const viewport = { top: 100, bottom: 500 };
    const delta = groupMentionRevealDelta({ top, bottom }, viewport);
    expect(delta).toBe(expected);
    expect(groupMentionRevealDelta({ top: top - expected, bottom: bottom - expected }, viewport)).toBe(0);
  });

  it('does not position from missing or invalid geometry', () => {
    expect(groupMentionRevealDelta({ top: 10, bottom: 10 }, { top: 0, bottom: 100 })).toBeNull();
    expect(groupMentionRevealDelta({ top: 10, bottom: 20 }, { top: 0, bottom: 0 })).toBeNull();
    expect(groupMentionRevealDelta({ top: NaN, bottom: 20 }, { top: 0, bottom: 100 })).toBeNull();
  });

  it('keeps closing a batch separate from reading it and isolates account and group', () => {
    const store = createGroupMentionDismissals(2);
    const listener = vi.fn();
    const off = store.subscribe(listener);
    const first = 'account-a:group-a';
    const other = 'account-a:group-b';
    store.dismiss(first, ['first', 'second']);
    const dismissed = store.get(first);
    store.dismiss(first, ['first']);
    expect(store.get(first)).toBe(dismissed);
    expect(listener).toHaveBeenCalledOnce();
    expect(['first', 'second', 'third'].filter(id => !store.get(first).has(id))).toEqual(['third']);
    expect(store.get(other).size).toBe(0);
    expect(store.get('account-b:group-a').size).toBe(0);
    store.dismiss(first, ['third']);
    expect([...store.get(first)]).toEqual(['first', 'second', 'third']);
    store.dismiss(other, ['first']);
    store.dismiss('account-b:group-a', ['first']);
    expect(store.get(first).size).toBe(0);
    off();
    store.dismiss(other, ['second']);
    expect(listener).toHaveBeenCalledTimes(4);
  });
});
