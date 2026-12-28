import { describe, expect, it } from 'vitest';

import {
  COMPOSER_CLIPBOARD_MAX_ENTRIES_PER_KIND,
  COMPOSER_CLIPBOARD_TTL_MS,
  ComposerClipboardStore,
  parseComposerClipboardEntry,
  type ComposerClipboardEntry,
} from '../composerClipboard';

const entry = (index: number, extra: Partial<ComposerClipboardEntry> = {}): ComposerClipboardEntry => ({
  id: index.toString(16).padStart(32, '0'), kind: 'chips', content: `content-${index}`, createdAt: 0, ...extra,
});

describe('composer clipboard store', () => {
  it('returns content only for the matching id and kind', () => {
    const store = new ComposerClipboardStore(() => 0);
    expect(store.add(entry(1))).toBe(true);
    expect(store.add(entry(1, { content: 'replacement' }))).toBe(false);
    expect(store.resolve('chips', entry(1).id)).toBe('content-1');
    expect(store.resolve('mention', entry(1).id)).toBeNull();
    expect(store.resolve('chips', entry(2).id)).toBeNull();
  });

  it('forgets copies after a day and keeps only the most recent ones', () => {
    let now = 0;
    const store = new ComposerClipboardStore(() => now);
    store.add(entry(1000, { kind: 'mention' }));
    for (let index = 0; index <= COMPOSER_CLIPBOARD_MAX_ENTRIES_PER_KIND; index += 1) store.add(entry(index));
    expect(store.resolve('chips', entry(0).id)).toBeNull();
    expect(store.resolve('chips', entry(1).id)).toBe('content-1');
    expect(store.resolve('mention', entry(1000).id)).toBe('content-1000');
    now = COMPOSER_CLIPBOARD_TTL_MS + 1;
    expect(store.list()).toEqual([]);
  });

  it('bounds the total size while keeping the newest copy', () => {
    const store = new ComposerClipboardStore(() => 0);
    const content = 'x'.repeat(12_000_000);
    for (const index of [1, 2, 3]) store.add(entry(index, { content }));
    expect(store.list().map(({ id }) => id)).toEqual([entry(2).id, entry(3).id]);
  });

  it('rejects malformed entries', () => {
    expect(parseComposerClipboardEntry(entry(1))).toEqual(entry(1));
    for (const value of [null, {}, entry(1, { id: 'short' }), { ...entry(1), kind: 'other' }, entry(1, { content: '' }), entry(1, { createdAt: Number.NaN })]) {
      expect(parseComposerClipboardEntry(value)).toBeNull();
    }
  });
});
