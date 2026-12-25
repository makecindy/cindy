// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { isValidElement, type ReactNode } from 'react';

import { fuzzyMatch } from '@/features/cc-agent/lib/fuzzyMatch';
import { highlightSegments } from '@/features/cc-agent/lib/highlightSegments';

function flatten(node: ReactNode): Array<{ kind: 'plain' | 'mark'; text: string }> {
  if (node == null || node === false) return [];
  if (typeof node === 'string') {
    return node.length > 0 ? [{ kind: 'plain', text: node }] : [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((c) => flatten(c));
  }
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    const child = props.children;
    const text = typeof child === 'string' ? child : '';
    return [{ kind: 'mark', text }];
  }
  return [];
}

function reconstruct(node: ReactNode): string {
  return flatten(node)
    .map((s) => s.text)
    .join('');
}

describe('highlightSegments — base', () => {
  it.each([
    ['📌 发布 🚀', '🚀', '📌 发布 ', '🚀'],
    ['İstanbul', 'bul', 'İstan', 'bul'],
  ])('highlights only the matching text in %s', (title, query, prefix, match) => {
    const hit = fuzzyMatch(title, query);
    expect(flatten(highlightSegments(title, hit?.indices ?? []))).toEqual([
      { kind: 'plain', text: prefix },
      { kind: 'mark', text: match },
    ]);
  });

  it('returns empty string for empty title', () => {
    expect(highlightSegments('', [])).toBe('');
    expect(highlightSegments('', [0, 1])).toBe('');
  });

  it('returns original title (string) when indices empty', () => {
    const out = highlightSegments('hello', []);
    expect(out).toBe('hello');
  });

  it('reconstructs original title exactly', () => {
    const cases: Array<[string, number[]]> = [
      ['hello world', [0, 6]],
      ['Refactor session header', [9, 10, 11]],
      ['x', [0]],
      ['abcdef', [0, 1, 2, 3, 4, 5]],
    ];
    for (const [title, indices] of cases) {
      expect(reconstruct(highlightSegments(title, indices))).toBe(title);
    }
  });

  it('marks the right characters', () => {
    const segs = flatten(highlightSegments('hello world', [6, 7]));
    expect(segs).toEqual([
      { kind: 'plain', text: 'hello ' },
      { kind: 'mark', text: 'wo' },
      { kind: 'plain', text: 'rld' },
    ]);
  });

  it('handles single-char title with full match', () => {
    const segs = flatten(highlightSegments('x', [0]));
    expect(segs).toEqual([{ kind: 'mark', text: 'x' }]);
  });

  it('handles match at first position', () => {
    const segs = flatten(highlightSegments('abc', [0]));
    expect(segs).toEqual([
      { kind: 'mark', text: 'a' },
      { kind: 'plain', text: 'bc' },
    ]);
  });

  it('handles match at last position', () => {
    const segs = flatten(highlightSegments('abc', [2]));
    expect(segs).toEqual([
      { kind: 'plain', text: 'ab' },
      { kind: 'mark', text: 'c' },
    ]);
  });

  it('handles every-character highlight', () => {
    expect(flatten(highlightSegments('abc', [0, 1, 2]))).toEqual([
      { kind: 'mark', text: 'abc' },
    ]);
  });
});

describe('highlightSegments — defensive', () => {
  it('skips out-of-bounds indices silently', () => {
    const segs = flatten(highlightSegments('abc', [0, 5, 10]));
    expect(segs).toEqual([
      { kind: 'mark', text: 'a' },
      { kind: 'plain', text: 'bc' },
    ]);
  });

  it('skips out-of-order indices (smaller-than-cursor)', () => {
    const segs = flatten(highlightSegments('abcd', [2, 1, 3]));
    expect(segs).toEqual([
      { kind: 'plain', text: 'a' },
      { kind: 'mark', text: 'bcd' },
    ]);
  });

  it('accepts custom highlightClassName via options', () => {
    const out = highlightSegments('abc', [1], { highlightClassName: 'custom-x' });
    const segs = Array.isArray(out) ? out : [out];
    const markEl = segs.find((s) => isValidElement(s));
    expect(markEl).toBeDefined();
    expect(isValidElement(markEl) && (markEl.props as { className: string }).className).toBe('custom-x');
  });

  it('keeps surrogate pairs intact when an index lands on a low surrogate', () => {
    const segs = flatten(highlightSegments('a😀b', [1, 2]));
    expect(segs).toEqual([
      { kind: 'plain', text: 'a' },
      { kind: 'mark', text: '😀' },
      { kind: 'plain', text: 'b' },
    ]);
  });

  it('extends an index on the high surrogate to the full pair', () => {
    const segs = flatten(highlightSegments('a😀b', [1]));
    expect(segs).toEqual([
      { kind: 'plain', text: 'a' },
      { kind: 'mark', text: '😀' },
      { kind: 'plain', text: 'b' },
    ]);
  });

  it('reconstructs titles containing astral characters exactly', () => {
    const title = 'a😀b𠀀c';
    const out = highlightSegments(title, [1, 2, 4, 5]);
    expect(reconstruct(out)).toBe(title);
  });
});
