// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { MobileHistoryGapItem } from '@/session/messageRenderModel';
import { useMessageGallerySource } from '@/session/useMessageGallerySource';

afterEach(cleanup);

const row = (key: string): MobileHistoryGapItem => ({ type: 'history_gap', key, loading: false });

it('does not read message keys or hold gallery rows after closing the viewer', () => {
  const initial = row('photo');
  const { result, rerender } = renderHook(
    ({ items, key }: { items: MobileHistoryGapItem[]; key: string | null }) =>
      useMessageGallerySource(items, ['photo'], key),
    { initialProps: { items: [initial], key: 'photo' as string | null } },
  );
  expect(result.current[0]).toBe(initial);
  let reads = 0;
  const unread = { ...initial, get key() { reads++; return 'photo'; } };
  rerender({ items: [unread], key: null });
  expect(result.current).toEqual([]);
  expect(reads).toBe(0);
});

it('reuses the selected rows without reading unrelated rows on every streaming update', () => {
  let reads = 0;
  const keys = Array.from({ length: 2000 }, (_, i) => String(i));
  const items = keys.map(key => ({ ...row(key), get key() { reads++; return key; } }));
  const source = keys[1200]!;
  const { result, rerender } = renderHook(
    (list: MobileHistoryGapItem[]) => useMessageGallerySource(list, keys, source),
    { initialProps: items },
  );
  const selected = result.current;
  expect(selected).toHaveLength(1);
  expect(selected[0]).toBe(items[1200]);
  reads = 0;
  const next = [...items];
  next[1999] = row('1999');
  rerender(next);
  expect(reads).toBeLessThanOrEqual(1);
  expect(result.current).toBe(selected);
  const updated = [...next];
  updated[1200] = row(source);
  rerender(updated);
  expect(result.current[0]).toBe(updated[1200]);
});

it('tracks repeated keys in order across reordering, removal and a change of preview', () => {
  const a = row('a'), b = row('b'), c = row('a');
  const { result, rerender } = renderHook(
    ({ items, key }: { items: MobileHistoryGapItem[]; key: string | null }) =>
      useMessageGallerySource(items, items.map(item => item.key), key),
    { initialProps: { items: [a, b, c], key: 'a' as string | null } },
  );
  expect(result.current).toEqual([a, c]);
  rerender({ items: [b, c, a], key: 'a' });
  expect(result.current[0]).toBe(c);
  expect(result.current[1]).toBe(a);
  rerender({ items: [b], key: 'a' });
  expect(result.current).toEqual([]);
  rerender({ items: [b], key: 'b' });
  expect(result.current).toEqual([b]);
  rerender({ items: [b], key: null });
  expect(result.current).toEqual([]);
});

it('does not use a row from another message when a list snapshot shifts', () => {
  const keys = ['a', 'b'];
  const a = row('a'), b = row('b');
  const { result, rerender } = renderHook(
    (items: MobileHistoryGapItem[]) => useMessageGallerySource(items, keys, 'a'),
    { initialProps: [a, b] },
  );
  rerender([b, a]);
  expect(result.current).toEqual([a]);
  rerender([b]);
  expect(result.current).toEqual([]);
});
