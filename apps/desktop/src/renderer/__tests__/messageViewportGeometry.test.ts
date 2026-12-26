// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { findViewportRange, MessageViewportGeometry } from '../components/chat/messageViewportGeometry';

describe('indexed message geometry', () => {
  it('matches resize notifications by element after reordering and replacing rows with the same key', () => {
    const geometry = new MessageViewportGeometry();
    const row = (key: string, height: number) => {
      const element = document.createElement('div');
      element.dataset.renderItemKey = key;
      element.getBoundingClientRect = () => new DOMRect(0, 0, 400, height);
      return element;
    };
    const a = row('a', 10), b = row('b', 20), replacement = row('a', 30);
    const items = document.createElement('div');
    const root = document.createElement('div');
    const observer = new MutationObserver(() => {});
    observer.observe(items, { childList: true });
    const refresh = (...rows: HTMLElement[]) => {
      items.replaceChildren(...rows);
      geometry.mutations(observer.takeRecords(), items);
      geometry.refresh(root, items, new Map());
    };
    refresh(a, b);
    refresh(b, a);
    geometry.resize(b, 20);
    geometry.resize(a, 10);
    expect(geometry.invalid).toBe(false);
    refresh(b, replacement);
    observer.disconnect();
    geometry.resize(a, 99);
    geometry.resize(replacement, 30);
    expect(geometry.invalid).toBe(false);
    geometry.resize(b, 21);
    expect(geometry.invalid).toBe(true);
  });

  it('keeps the row index rebuild pending across a refresh of stale pre-commit DOM', () => {
    const geometry = new MessageViewportGeometry();
    const row = (key: string, height: number) => {
      const element = document.createElement('div');
      element.dataset.renderItemKey = key;
      element.getBoundingClientRect = () => new DOMRect(0, 0, 400, height);
      return element;
    };
    const a = row('a', 10), b = row('b', 20);
    const items = document.createElement('div');
    const root = document.createElement('div');
    items.replaceChildren(a);
    geometry.refresh(root, items, new Map());
    expect(geometry.keys).toEqual(['a']);
    geometry.markStructurePending();
    items.replaceChildren(a, b);
    geometry.refresh(root, items, new Map());
    expect(geometry.keys).toEqual(['a', 'b']);
    expect(geometry.rows.length).toBe(2);
  });

  it('matches intersecting rows including exact boundaries, gaps and zero-height rows', () => {
    const tops: number[] = [], bottoms: number[] = [];
    let cursor = 19;
    for (let i = 0; i < 500; i++) {
      cursor += i % 7;
      tops.push(cursor); cursor += (i * 37) % 401; bottoms.push(cursor);
    }
    for (const top of [-1000, ...tops, ...bottoms, cursor + 1]) {
      for (const height of [0, 1, 600, 1600]) {
        const { start, end } = findViewportRange(tops, bottoms, top, top + height);
        expect(tops.slice(start, end).map((_, i) => start + i)).toEqual(
          tops.flatMap((value, i) => bottoms[i] >= top && value <= top + height ? [i] : []),
        );
      }
    }
  });
  it('handles empty history', () => {
    expect(findViewportRange([], [], 0, 800)).toEqual({ start: 0, end: 0 });
  });
});
