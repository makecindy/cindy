import { describe, expect, it } from 'vitest';

import {
  EDIT_DIFF_MAX_CHARS,
  findClosestEditMatch,
  formatEditDiff,
} from '../editFeedback';

describe('editFeedback', () => {
  it('formats line-numbered unified hunks with surrounding context and ellipsis between disjoint edits', () => {
    const before = [
      'line 1',
      'line 2',
      'target A',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'line 9',
      'target B',
      'line 11',
    ].join('\n');
    const after = before.replace('target A', 'updated A').replace('target B', 'updated B');

    const diff = formatEditDiff(before, after);
    expect(diff).toContain(' 1: line 1');
    expect(diff).toContain('-3: target A');
    expect(diff).toContain('+3: updated A');
    expect(diff).toContain('...');
    expect(diff).toContain('-10: target B');
    expect(diff).toContain('+10: updated B');
    expect(diff).toContain(' 11: line 11');
  });

  it('caps large diffs on a line boundary and handles trailing-newline-only changes', () => {
    const before = Array.from({ length: 120 }, (_, i) => `old_${i}_${'x'.repeat(30)}`).join('\n');
    const after = Array.from({ length: 120 }, (_, i) => `new_${i}_${'y'.repeat(30)}`).join('\n');
    const capped = formatEditDiff(before, after, 500);
    expect(capped.length).toBeLessThanOrEqual(500);
    expect(capped).toContain('diff truncated');

    expect(formatEditDiff('abc', 'abc\n')).toBe('[Added trailing newline]');
    expect(formatEditDiff('abc\n', 'abc')).toBe('[Removed trailing newline]');
    expect(formatEditDiff('same\n', 'same\n')).toBe('');
    expect(EDIT_DIFF_MAX_CHARS).toBe(3_000);
  });

  it('falls back to a summary when edits exceed Myers bound or file size limits', () => {
    const before = Array.from({ length: 400 }, (_, i) => `before_${i}`).join('\n');
    const after = Array.from({ length: 400 }, (_, i) => `after_${i}`).join('\n');
    const diff = formatEditDiff(before, after);
    expect(diff).toContain('Diff too large to display');
    expect(diff).toContain('1-400');

    const hugeCharsBefore = `start\n${`${'x'.repeat(600)}\n`.repeat(1_000)}end\n`;
    const hugeCharsAfter = `START\n${`${'x'.repeat(600)}\n`.repeat(1_000)}END\n`;
    expect(formatEditDiff(hugeCharsBefore, hugeCharsAfter)).toBe(
      '[Diff too large to display; read the file to inspect.]',
    );

    const manyLinesBefore = `a\n${'x\n'.repeat(20_005)}b\n`;
    const manyLinesAfter = `A\n${'x\n'.repeat(20_005)}B\n`;
    expect(formatEditDiff(manyLinesBefore, manyLinesAfter)).toBe(
      '[Diff too large to display; read the file to inspect.]',
    );
  });

  it('quotes closest numbered lines for near-miss edits and omits noise for unrelated strings', () => {
    const content = [
      'export function greet(name: string) {',
      '  const prefix = "Hello";',
      '  return `${prefix}, ${name}!`;',
      '}',
    ].join('\n');

    const close = findClosestEditMatch(
      content,
      '    const prefix = "Hello";\n    return `${prefix}, ${name}?`;',
    );
    expect(close).not.toBeNull();
    expect(close).toContain('Closest lines in file (lines 1-4):');
    expect(close).toContain('2\t  const prefix = "Hello";');
    expect(close).toContain('3\t  return `${prefix}, ${name}!`;');

    expect(findClosestEditMatch(content, 'zzz_completely_unrelated_token')).toBeNull();
    expect(findClosestEditMatch('', 'abc')).toBeNull();
    expect(findClosestEditMatch(content, '   \n   ')).toBeNull();
    expect(findClosestEditMatch(`${`${'x'.repeat(600)}\n`.repeat(1_000)}`, 'x'.repeat(20))).toBeNull();
    expect(findClosestEditMatch('const x = 1;\n', 'a'.repeat(9_000))).toBeNull();
  });

  it('preserves valid UTF-16 surrogate pairs when single-line diff or closest snippets exceed budget', () => {
    const longBefore = `${'x'.repeat(2943)}😀${'x'.repeat(4000)}`;
    const diff = formatEditDiff(longBefore, 'new');
    expect(diff.isWellFormed()).toBe(true);
    expect(diff).toContain('diff truncated');

    const longLine = `const banner = "${'a'.repeat(1457)}😀${'b'.repeat(2000)}";`;
    const closest = findClosestEditMatch(longLine, `const banner = "${'a'.repeat(1457)}😀${'c'.repeat(2000)}";`);
    expect(closest).not.toBeNull();
    expect(closest!.isWellFormed()).toBe(true);
    expect(closest).toContain('snippet truncated');
  });
});
