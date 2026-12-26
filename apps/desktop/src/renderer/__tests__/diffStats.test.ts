import { describe, it, expect } from 'vitest';

import {
  computeDiffStats,
  computeUnifiedDiffStats,
  requestDiffDetails,
  requestToolDiffDetails,
  statsForToolCall,
} from '@/lib/agent-actions/diffStats';

describe('computeDiffStats', () => {
  it('returns 0/0 for identical strings', () => {
    expect(computeDiffStats('abc', 'abc')).toEqual({ add: 0, del: 0 });
  });

  it('counts a single-line replacement as +1 -1', () => {
    expect(computeDiffStats('hello', 'world')).toEqual({ add: 1, del: 1 });
  });

  it('counts pure additions when oldStr is empty', () => {
    expect(computeDiffStats('', 'a\nb\nc')).toEqual({ add: 3, del: 0 });
  });

  it('counts pure deletions', () => {
    expect(computeDiffStats('a\nb\nc', '')).toEqual({ add: 0, del: 3 });
  });

  it('strips trailing newlines so they do not count as a phantom line', () => {
    expect(computeDiffStats('', 'one line\n')).toEqual({ add: 1, del: 0 });
  });
});

describe('computeUnifiedDiffStats', () => {
  it('counts changed rows while excluding file and hunk headers', () => {
    expect(computeUnifiedDiffStats([
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      ' context',
      '-old',
      '+new',
      '+extra',
    ].join('\n'))).toEqual({ add: 2, del: 1 });
  });

  it('returns null when the unified diff has no changed rows', () => {
    expect(computeUnifiedDiffStats('')).toBeNull();
    expect(computeUnifiedDiffStats('@@ -1 +1 @@\n context')).toBeNull();
    expect(computeUnifiedDiffStats('--- a/file.ts\n+++ b/file.ts')).toBeNull();
  });

  it('counts changed content that resembles file headers inside multiple hunks', () => {
    const diff = [
      '--- a/first.ts',
      '+++ b/first.ts',
      '@@ -0,0 +1 @@',
      '+++ b/f',
      '@@ -2 +2,0 @@',
      '---counter;',
      '--- a/second.ts',
      '+++ b/second.ts',
      '@@ -5 +5,2 @@',
      ' unchanged',
      '+ordinary addition',
    ].join('\n');

    expect(statsForToolCall('file_change', { changes: [{ diff }] })).toEqual({ add: 2, del: 1 });
  });

  it('preserves CRLF and fragment fallback counting', () => {
    expect(
      statsForToolCall('file_change', {
        changes: [
          { diff: '--- a/file.ts\r\n+++ b/file.ts\r\n@@ -1 +1 @@\r\n---content\r\n+++content' },
          { diff: '--- fragment header\n+++ fragment header\n+fragment add\n-fragment del' },
        ],
      }),
    ).toEqual({ add: 2, del: 2 });
  });

  it('counts available rows in a truncated hunk', () => {
    expect(computeUnifiedDiffStats('@@ -1,2 +1,2 @@\n-old\n+new')).toEqual({ add: 1, del: 1 });
  });

  it('keeps counting a unified diff larger than the Edit input guard', () => {
    const largeLine = 'x'.repeat(1_000_100);
    expect(computeUnifiedDiffStats(`+${largeLine}\n-${largeLine}`)).toEqual({ add: 1, del: 1 });
  });
});

describe('statsForToolCall', () => {
  it('returns null for non-diff tools', () => {
    expect(statsForToolCall('Read', { file_path: '/foo' })).toBeNull();
    expect(statsForToolCall('Bash', { command: 'ls' })).toBeNull();
    expect(statsForToolCall('Grep', { pattern: 'foo' })).toBeNull();
    expect(statsForToolCall('TodoWrite', { todos: [] })).toBeNull();
  });

  it('returns null when toolInput is null', () => {
    expect(statsForToolCall('Edit', null)).toBeNull();
  });

  it('Edit: real diff of old_string vs new_string', () => {
    const stats = statsForToolCall('Edit', {
      file_path: '/foo',
      old_string: 'hello',
      new_string: 'world',
    });
    expect(stats).toEqual({ add: 1, del: 1 });
  });

  it('Write: full content as +N -0', () => {
    const stats = statsForToolCall('Write', {
      file_path: '/foo',
      content: 'a\nb\nc',
    });
    expect(stats).toEqual({ add: 3, del: 0 });
  });

  it('MultiEdit: sum of edits[]', () => {
    const stats = statsForToolCall('MultiEdit', {
      file_path: '/foo',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: '', new_string: 'x\ny' },
        { old_string: 'p\nq', new_string: 'p' },
      ],
    });
    expect(stats).not.toBeNull();
    expect(stats!.add).toBeGreaterThanOrEqual(3);
    expect(stats!.del).toBeGreaterThanOrEqual(2);
  });

  it('MultiEdit: empty edits[] returns +0 -0 (not null)', () => {
    expect(statsForToolCall('MultiEdit', { edits: [] })).toEqual({ add: 0, del: 0 });
  });

  it('pi edit: sums edits[].oldText/newText like MultiEdit', () => {
    const stats = statsForToolCall('edit', {
      path: '/foo',
      edits: [
        { oldText: 'a', newText: 'b' },
        { oldText: '', newText: 'x\ny' },
      ],
    });
    expect(stats).toEqual({ add: 3, del: 1 });
  });

  it('pi edit: legacy top-level oldText/newText yields real counts, not +0 -0', () => {
    expect(statsForToolCall('edit', {
      path: '/foo',
      oldText: 'old A\nold B',
      newText: 'new A',
    })).toEqual({ add: 1, del: 2 });
  });

  it('pi edit: top-level pair is counted after edits[] when both are present', () => {
    expect(statsForToolCall('edit', {
      path: '/foo',
      edits: [{ oldText: 'a', newText: 'b' }],
      oldText: 'c',
      newText: 'd',
    })).toEqual({ add: 2, del: 2 });
  });

  it('pi edit: no usable replacement returns +0 -0 (not null)', () => {
    expect(statsForToolCall('edit', { path: '/foo' })).toEqual({ add: 0, del: 0 });
  });

  it('pi write: full content as +N -0', () => {
    expect(statsForToolCall('write', { path: '/foo', content: 'a\nb' })).toEqual({
      add: 2,
      del: 0,
    });
  });

  it('pi read-only tools stay null', () => {
    expect(statsForToolCall('read', { path: '/foo' })).toBeNull();
    expect(statsForToolCall('bash', { command: 'ls' })).toBeNull();
    expect(statsForToolCall('grep', { pattern: 'foo' })).toBeNull();
  });

  it('file_change: sums unified diffs across all changed files', () => {
    expect(statsForToolCall('file_change', {
      changes: [
        { diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new' },
        { diff: '+++ b/b.ts\n+one\n+two' },
        { diff: '' },
      ],
    })).toEqual({ add: 3, del: 1 });
  });

  it('file_change: returns null when no valid unified diff is available', () => {
    expect(statsForToolCall('file_change', { changes: [{ diff: '' }] })).toBeNull();
    expect(statsForToolCall('file_change', { changes: [{ nope: true }] })).toBeNull();
  });

  it('file_change: keeps counting all changes beyond the Edit segment cap', () => {
    const changes = Array.from({ length: 201 }, (_, index) => ({ diff: `+line-${index}` }));
    expect(statsForToolCall('file_change', { changes })).toEqual({ add: 201, del: 0 });
  });
});

describe('diff details worker fallback', () => {
  it('keeps bounded identical text as context without changing thresholds or unequal previews', async () => {
    const workerGlobal = globalThis as typeof globalThis & { Worker?: typeof Worker };
    const previousWorker = workerGlobal.Worker;
    Object.defineProperty(workerGlobal, 'Worker', {
      configurable: true,
      value: undefined,
      writable: true,
    });
    try {
      const longText = 'same content\n'.repeat(3_000);
      const identical = await requestDiffDetails(longText, longText);
      expect(identical.stats).toEqual({ add: 0, del: 0 });
      expect(identical.rows).toHaveLength(600);
      expect(identical.rows.every(({ type }) => type === 'ctx')).toBe(true);
      expect(identical.truncated).toBe(true);

      const nearMatch = await requestDiffDetails(
        longText,
        longText.replace('same content', 'same contents'),
      );
      expect(nearMatch.stats).toEqual({ add: 600, del: 600 });
      expect(nearMatch.rows.some(({ type }) => type === 'add')).toBe(true);
      expect(nearMatch.rows.some(({ type }) => type === 'del')).toBe(true);

      const atThreshold = 'x'.repeat(16_000);
      const thresholdDetails = await requestDiffDetails(atThreshold, atThreshold);
      expect(thresholdDetails.stats).toEqual({ add: 0, del: 0 });
      expect(thresholdDetails.truncated).toBeUndefined();

      const shortDetails = await requestDiffDetails('same', 'same');
      expect(shortDetails.stats).toEqual({ add: 0, del: 0 });
      expect(shortDetails.rows.every(({ type }) => type === 'ctx')).toBe(true);
      expect(shortDetails.truncated).toBeUndefined();
    } finally {
      Object.defineProperty(workerGlobal, 'Worker', {
        configurable: true,
        value: previousWorker,
        writable: true,
      });
    }
  });

  it('uses bounded previews when the worker is unavailable', async () => {
    const workerGlobal = globalThis as typeof globalThis & { Worker?: typeof Worker };
    const previousWorker = workerGlobal.Worker;
    Object.defineProperty(workerGlobal, 'Worker', {
      configurable: true,
      value: undefined,
      writable: true,
    });
    try {
      const edits = Array.from({ length: 12 }, (_, index) => ({
        old_string: `old-${index}\n`.repeat(700),
        new_string: `new-${index}\n`.repeat(700),
      }));
      const result = await requestToolDiffDetails('MultiEdit', { edits });
      expect(result).not.toBeNull();
      expect(result?.truncated).toBe(true);
      expect(result?.segments).toHaveLength(edits.length);
      expect(result?.segments.every(({ details }) => details.truncated === true)).toBe(true);
      expect(result?.segments.every(({ details }) => details.rows.length <= 1_200)).toBe(true);
    } finally {
      Object.defineProperty(workerGlobal, 'Worker', {
        configurable: true,
        value: previousWorker,
        writable: true,
      });
    }
  });
});
