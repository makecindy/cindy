import { describe, expect, it, vi } from 'vitest';
import { createGroupMentionDismissals, hasReadableGroupMention } from '../botGroupMentions';

describe('personal group mentions', () => {
  it('requires sixty percent of the shorter of the original and visible timeline', () => {
    expect(hasReadableGroupMention(59, 100, 500)).toBe(false);
    expect(hasReadableGroupMention(60, 100, 500)).toBe(true);
    expect(hasReadableGroupMention(299, 1000, 500)).toBe(false);
    expect(hasReadableGroupMention(300, 1000, 500)).toBe(true);
    expect(hasReadableGroupMention(0, 0, 500)).toBe(false);
    expect(hasReadableGroupMention(0, 100, 0)).toBe(false);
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
