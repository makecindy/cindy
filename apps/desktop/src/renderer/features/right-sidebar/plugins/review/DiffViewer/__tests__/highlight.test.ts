// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useMemo } from 'react';
import type { FileDiff } from '@/lib/gitReview.types';
import type { HighlightWorkerRequest } from '@/lib/highlight.worker';
import { buildDiffRows } from '../diffRows';
import {
  collectHighlightPlan,
  getCachedHighlight,
  HIGHLIGHT_MAX_DIFF_LINES,
  HIGHLIGHT_WORKER_BATCH_SIZE,
  highlightLine,
  highlightLines,
} from '../highlight';
import { useDiffHighlights } from '../useDiffHighlights';

type WorkerListener = (event: MessageEvent | ErrorEvent) => void;

class MockHighlightWorker {
  static instances: MockHighlightWorker[] = [];

  readonly listeners = new Map<string, WorkerListener[]>();
  readonly postMessage = vi.fn<(message: HighlightWorkerRequest) => void>();
  readonly terminate = vi.fn();

  constructor() {
    MockHighlightWorker.instances.push(this);
  }

  addEventListener(type: string, listener: WorkerListener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emitError(message: string): void {
    for (const listener of this.listeners.get('error') ?? []) {
      listener(new ErrorEvent('error', { message }));
    }
  }

  respond(html: string): void {
    const request = this.postMessage.mock.calls.at(-1)![0];
    const data =
      'lines' in request
        ? { id: request.id, ok: true, results: request.lines.map(() => html) }
        : { id: request.id, ok: true, html };
    for (const listener of this.listeners.get('message') ?? []) {
      listener(new MessageEvent('message', { data }));
    }
  }

  respondBatch(results: string[], callIndex = -1): void {
    const request = this.postMessage.mock.calls.at(callIndex)![0];
    for (const listener of this.listeners.get('message') ?? []) {
      listener(new MessageEvent('message', { data: { id: request.id, ok: true, results } }));
    }
  }

  respondError(error: string, callIndex = -1): void {
    const request = this.postMessage.mock.calls.at(callIndex)![0];
    for (const listener of this.listeners.get('message') ?? []) {
      listener(new MessageEvent('message', { data: { id: request.id, ok: false, error } }));
    }
  }
}

function makeDiff(id: string, path: string, contents: readonly string[]): FileDiff {
  return {
    id,
    source: 'unstaged',
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: null,
    additions: contents.length,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    error: null,
    hunks: [
      {
        index: 0,
        header: `@@ -0,0 +1,${contents.length} @@`,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: contents.length,
        section: '',
        raw: '',
        selectableLines: contents.map((_, index) => index),
        lines: contents.map((content, index) => ({
          index,
          type: 'add',
          content,
          raw: `+${content}`,
          oldLineNumber: null,
          newLineNumber: index + 1,
          originalLineNumber: index + 1,
          selectable: true,
          noTrailingNewLine: false,
        })),
      },
    ],
  };
}

describe('DiffViewer highlight worker', () => {
  afterEach(() => {
    cleanup();
    for (const worker of MockHighlightWorker.instances) worker.emitError('test finished');
    vi.unstubAllGlobals();
    MockHighlightWorker.instances = [];
  });

  it('terminates and recreates the worker after an error', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);

    const first = highlightLine('typescript', 'const first = 1;');
    expect(MockHighlightWorker.instances).toHaveLength(1);
    MockHighlightWorker.instances[0].emitError('worker crashed');
    await expect(first).resolves.toBeNull();
    expect(MockHighlightWorker.instances[0].terminate).toHaveBeenCalledTimes(1);

    void highlightLine('typescript', 'const second = 2;');
    expect(MockHighlightWorker.instances).toHaveLength(2);
  });

  it('reuses cached highlighting on the first render after returning to a diff', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);
    const content = 'const revisited = 1;';
    const html = '<span class="hljs-keyword">const</span> revisited = 1;';
    const diff = makeDiff('unstaged:revisited.ts', 'revisited.ts', [content]);
    const rows = buildDiffRows(diff.hunks, 'unified');
    const first = renderHook(() => useDiffHighlights(diff, rows));
    expect(first.result.current.size).toBe(0);
    await act(async () => {
      MockHighlightWorker.instances[0].respond(html);
    });
    expect(first.result.current.get('0:0')).toBe(html);
    first.unmount();

    const rendered: Array<string | undefined> = [];
    const returned = renderHook(
      ({ value }) => {
        const currentRows = useMemo(() => buildDiffRows(value.hunks, 'unified'), [value.hunks]);
        const highlights = useDiffHighlights(value, currentRows);
        rendered.push(highlights.get('0:0'));
        return highlights;
      },
      { initialProps: { value: diff } },
    );
    expect(rendered[0]).toBe(html);

    for (let i = 0; i < 2000; i += 1) {
      const otherContent = `const cachePressure${i} = 0;`;
      const pending = highlightLine('typescript', otherContent);
      MockHighlightWorker.instances[0].respond(otherContent);
      await pending;
    }
    expect(getCachedHighlight('typescript', content)).toBeUndefined();
    const beforeRefresh = rendered.length;
    returned.rerender({ value: structuredClone(diff) });
    expect(rendered.slice(beforeRefresh).every((value) => value === html)).toBe(true);

    const changed = structuredClone(diff);
    changed.hunks[0].lines[0].content = 'const revisited = 2;';
    returned.rerender({ value: changed });
    expect(returned.result.current.has('0:0')).toBe(false);
    await act(async () => {
      MockHighlightWorker.instances[0].respond('const revisited = 2;');
    });
    expect(returned.result.current.get('0:0')).toBe('const revisited = 2;');
  });

  it('batches 400 uncached diff lines into a single worker postMessage', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);
    const lines = Array.from({ length: HIGHLIGHT_MAX_DIFF_LINES }, (_, i) => `const batchLine${i} = ${i};`);
    const diff = makeDiff('unstaged:batch-400.ts', 'batch-400.ts', lines);
    const rows = buildDiffRows(diff.hunks, 'unified');

    const hook = renderHook(() => useDiffHighlights(diff, rows));
    expect(MockHighlightWorker.instances).toHaveLength(1);
    const worker = MockHighlightWorker.instances[0];
    expect(worker.postMessage).toHaveBeenCalledTimes(1);

    const request = worker.postMessage.mock.calls[0][0];
    expect('lines' in request && request.lines).toEqual(lines);
    expect(request.lang).toBe('typescript');

    await act(async () => {
      worker.respondBatch(lines.map((line) => `<span class="hl">${line}</span>`));
    });

    expect(hook.result.current.size).toBe(HIGHLIGHT_MAX_DIFF_LINES);
    expect(hook.result.current.get('0:0')).toBe('<span class="hl">const batchLine0 = 0;</span>');
    expect(hook.result.current.get(`0:${HIGHLIGHT_MAX_DIFF_LINES - 1}`)).toBe(
      `<span class="hl">const batchLine${HIGHLIGHT_MAX_DIFF_LINES - 1} = ${HIGHLIGHT_MAX_DIFF_LINES - 1};</span>`,
    );
  });

  it('deduplicates repeated lines and skips already-cached lines in batch requests', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);
    const cachedLine = 'const preCachedBatchLine = 42;';
    const duplicateLine = 'const duplicatedBatchLine = 99;';
    const uniqueLine = 'const uniqueBatchLine = 7;';

    const seed = highlightLine('typescript', cachedLine);
    const worker = MockHighlightWorker.instances[0];
    worker.respond('<span class="cached">cached</span>');
    await seed;
    worker.postMessage.mockClear();

    const diff = makeDiff('unstaged:dedup.ts', 'dedup.ts', [
      cachedLine,
      duplicateLine,
      uniqueLine,
      duplicateLine,
      cachedLine,
    ]);
    const rows = buildDiffRows(diff.hunks, 'unified');
    const hook = renderHook(() => useDiffHighlights(diff, rows));

    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const request = worker.postMessage.mock.calls[0][0];
    expect('lines' in request && request.lines).toEqual([duplicateLine, uniqueLine]);

    await act(async () => {
      worker.respondBatch(['<span>dup</span>', '<span>uniq</span>']);
    });

    expect(hook.result.current.get('0:0')).toBe('<span class="cached">cached</span>');
    expect(hook.result.current.get('0:1')).toBe('<span>dup</span>');
    expect(hook.result.current.get('0:2')).toBe('<span>uniq</span>');
    expect(hook.result.current.get('0:3')).toBe('<span>dup</span>');
    expect(hook.result.current.get('0:4')).toBe('<span class="cached">cached</span>');

    worker.postMessage.mockClear();
    const secondHook = renderHook(() => useDiffHighlights(diff, rows));
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(secondHook.result.current.size).toBe(5);
  });

  it('deduplicates concurrent in-flight highlightLines and highlightLine calls', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);
    const shared = 'const inflightShared = 1;';
    const extra = 'const inflightExtra = 2;';

    const first = highlightLines('typescript', [shared]);
    const worker = MockHighlightWorker.instances[0];
    expect(worker.postMessage).toHaveBeenCalledTimes(1);

    const single = highlightLine('typescript', shared);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);

    const second = highlightLines('typescript', [shared, extra]);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    const secondRequest = worker.postMessage.mock.calls[1][0];
    expect('lines' in secondRequest && secondRequest.lines).toEqual([extra]);

    worker.respondBatch(['<span>shared</span>'], 0);
    worker.respondBatch(['<span>extra</span>'], 1);

    await expect(first).resolves.toEqual(new Map([[shared, '<span>shared</span>']]));
    await expect(single).resolves.toBe('<span>shared</span>');
    await expect(second).resolves.toEqual(
      new Map([
        [shared, '<span>shared</span>'],
        [extra, '<span>extra</span>'],
      ]),
    );
  });

  it('chunks oversized direct highlightLines batches and recovers after worker errors', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);
    const total = HIGHLIGHT_WORKER_BATCH_SIZE + 25;
    const lines = Array.from({ length: total }, (_, i) => `const chunkItem${i} = ${i};`);

    const pending = highlightLines('typescript', lines);
    const worker = MockHighlightWorker.instances[0];
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    const firstReq = worker.postMessage.mock.calls[0][0];
    const secondReq = worker.postMessage.mock.calls[1][0];
    expect('lines' in firstReq && firstReq.lines).toHaveLength(HIGHLIGHT_WORKER_BATCH_SIZE);
    expect('lines' in secondReq && secondReq.lines).toHaveLength(25);

    worker.respondBatch(
      lines.slice(0, HIGHLIGHT_WORKER_BATCH_SIZE).map((l) => `<i>${l}</i>`),
      0,
    );
    worker.respondError('boom', 1);

    const result = await pending;
    expect(result.size).toBe(HIGHLIGHT_WORKER_BATCH_SIZE);
    expect(result.get(lines[0])).toBe(`<i>${lines[0]}</i>`);
    expect(result.has(lines[HIGHLIGHT_WORKER_BATCH_SIZE])).toBe(false);

    const crashedBatch = highlightLines('typescript', ['const crashRecoveryA = 1;']);
    worker.emitError('worker died');
    await expect(crashedBatch).resolves.toEqual(new Map());
    expect(worker.terminate).toHaveBeenCalledTimes(1);

    const recovered = highlightLines('typescript', ['const crashRecoveryA = 1;']);
    expect(MockHighlightWorker.instances).toHaveLength(2);
    MockHighlightWorker.instances[1].respondBatch(['<b>recovered</b>']);
    await expect(recovered).resolves.toEqual(new Map([['const crashRecoveryA = 1;', '<b>recovered</b>']]));
  });

  it('collectHighlightPlan skips diffs exceeding HIGHLIGHT_MAX_DIFF_LINES in a single pass', () => {
    const lines = Array.from({ length: HIGHLIGHT_MAX_DIFF_LINES + 1 }, (_, i) => `const over${i} = ${i};`);
    const diff = makeDiff('unstaged:over.ts', 'over.ts', lines);
    const rows = buildDiffRows(diff.hunks, 'unified');

    const plan = collectHighlightPlan(rows);
    expect(plan.skip).toBe(true);
    expect(plan.lines).toEqual([]);
  });

  it('ignores stale batch responses when diff changes before completion', async () => {
    vi.stubGlobal('Worker', MockHighlightWorker);
    const firstDiff = makeDiff('unstaged:stale-a.ts', 'stale-a.ts', ['const staleA = 1;']);
    const secondDiff = makeDiff('unstaged:stale-b.ts', 'stale-b.ts', ['const staleB = 2;']);

    const hook = renderHook(
      ({ diff }) => {
        const rows = useMemo(() => buildDiffRows(diff.hunks, 'unified'), [diff.hunks]);
        return useDiffHighlights(diff, rows);
      },
      { initialProps: { diff: firstDiff } },
    );
    const worker = MockHighlightWorker.instances[0];
    expect(worker.postMessage).toHaveBeenCalledTimes(1);

    hook.rerender({ diff: secondDiff });
    expect(worker.postMessage).toHaveBeenCalledTimes(2);

    await act(async () => {
      worker.respondBatch(['<span>A</span>'], 0);
    });
    expect(hook.result.current.size).toBe(0);

    await act(async () => {
      worker.respondBatch(['<span>B</span>'], 1);
    });
    expect(hook.result.current.get('0:0')).toBe('<span>B</span>');
  });
});
