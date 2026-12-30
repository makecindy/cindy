import { describe, expect, it } from 'vitest';
import { markdownLinkLabelRanges } from '../botGroupMentions';

function legacyMarkdownLinkLabelRanges(input: string): Array<[number, number]> {
  if (!input.includes('[')) return [];
  const ranges: Array<[number, number]> = [];
  const openBrackets: number[] = [];
  let i = 0;
  while (i < input.length) {
    if (input[i] === '\\') {
      let slashEnd = i;
      while (input[slashEnd] === '\\') slashEnd += 1;
      const next = input[slashEnd];
      i = (slashEnd - i) % 2 === 1 && (next === '[' || next === ']') ? slashEnd + 1 : slashEnd;
      continue;
    }
    if (input[i] === '!' && input[i + 1] === '[') {
      openBrackets.push(i + 1);
      i += 2;
      continue;
    }
    if (input[i] === '[') {
      openBrackets.push(i);
      i += 1;
      continue;
    }
    if (input[i] === ']') {
      const openBracket = openBrackets.pop();
      if (openBracket !== undefined && input[i + 1] === '(') {
        let depth = 0;
        let closeParen = i + 2;
        for (; closeParen < input.length; closeParen += 1) {
          if (input[closeParen] === '\\') {
            closeParen += 1;
            continue;
          }
          if (input[closeParen] === '(') depth += 1;
          else if (input[closeParen] === ')') {
            if (depth === 0) break;
            depth -= 1;
          }
        }
        if (closeParen < input.length) {
          ranges.push([openBracket + 1, i]);
          i = closeParen + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  if (ranges.length <= 1) return ranges;
  ranges.sort(([startA, endA], [startB, endB]) => startA - startB || endA - endB);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('markdownLinkLabelRanges', () => {
  it('matches the previous inline-link ranges for fixed-seed random inputs', () => {
    const random = seededRandom(0x5eed1234);
    const alphabet = ['[', ']', '(', ')', '!', '\\', '@', '＠', 'a', 'b', ' ', '\n', '\r', '\t', '`', '~', 'x', '小', '满'];
    for (let sample = 0; sample < 8000; sample += 1) {
      const length = Math.floor(random() * 48);
      let text = '';
      for (let index = 0; index < length; index += 1) text += alphabet[Math.floor(random() * alphabet.length)];
      expect(markdownLinkLabelRanges(text), text).toEqual(legacyMarkdownLinkLabelRanges(text));
    }
  });

  it('returns the same ranges for nested, escaped, empty and adjacent labels', () => {
    for (const text of [
      '[a [b](c)](d)',
      '[a](https://example.com/a\\(b)',
      '[a](https://example.com/a\\)b)',
      '[a](https://example.com/a(b)c)',
      '[](x) [b](y)',
      '![alt](image.png)',
      '[＠小满 \\] notes](https://example.com)',
      '[＠小满 \\[](https://example.com)',
      '[＠小满](https://example.com',
      '[a] [b](c) [d](',
      '[[[[a]]]](b)',
    ]) {
      expect(markdownLinkLabelRanges(text), text).toEqual(legacyMarkdownLinkLabelRanges(text));
    }
  });

  it('keeps unclosed destinations linear as the input doubles', () => {
    const build = (repeats: number) => '[＠小满]('.repeat(repeats);
    const half = build(2600);
    const full = build(5200);
    const measure = (text: string) => {
      markdownLinkLabelRanges(text);
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 7; sample += 1) {
        const startedAt = performance.now();
        for (let i = 0; i < 20; i += 1) markdownLinkLabelRanges(text);
        best = Math.min(best, performance.now() - startedAt);
      }
      return best;
    };
    measure(half);
    measure(full);
    const halfTime = measure(half);
    const fullTime = measure(full);
    expect(fullTime).toBeLessThanOrEqual(halfTime * 3);
  });
});
