// @vitest-environment jsdom

import { createElement, useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff, Hunk } from '@/lib/gitReview.types';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count === undefined ? key : `${key} ${options.count}`,
  }),
}));

vi.mock('../DiffViewer/MarkdownDiffPreview', () => ({
  MarkdownDiffPreview: ({ onPreviewSettled }: { onPreviewSettled?: () => void }) => {
    useEffect(() => {
      const frame = requestAnimationFrame(() => onPreviewSettled?.());
      return () => cancelAnimationFrame(frame);
    }, [onPreviewSettled]);
    return createElement('div', { 'data-review-markdown-preview': 'true' });
  },
}));

import { DiffList } from '../ReviewTabBody';

const ROW_LINES = 60;
const VIEWPORT_HEIGHT = 800;

const CARD_HEIGHTS: Record<string, number> = {
  'unstaged:AGENTS.md': 520,
  'unstaged:first.ts': 300,
  'unstaged:second.ts': 640,
  'unstaged:third.ts': 280,
};
const EXPECTED_STARTS = [0, 520, 820, 1460];
const BASE_CARD_HEIGHTS = { ...CARD_HEIGHTS };

function hunkOfContextLines(index: number, count: number): Hunk {
  const lines = Array.from({ length: count }, (_, i) => ({
    index: i,
    type: 'context' as const,
    content: `line ${i}`,
    oldLineNumber: i + 1,
    newLineNumber: i + 1,
    originalLineNumber: i + 1,
    selectable: false,
    noTrailingNewLine: false,
    raw: ` line ${i}`,
  }));
  return {
    index,
    header: `@@ -1,${count} +1,${count} @@`,
    oldStart: 1,
    oldLines: count,
    newStart: 1,
    newLines: count,
    section: '',
    lines,
    selectableLines: [],
    raw: '',
  };
}

function makeDiff(path: string): FileDiff {
  const hunk = hunkOfContextLines(0, ROW_LINES);
  return {
    id: `unstaged:${path}`,
    source: 'unstaged',
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: null,
    additions: 1,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [hunk],
    error: null,
  };
}

const DIFFS: FileDiff[] = [
  makeDiff('AGENTS.md'),
  makeDiff('first.ts'),
  makeDiff('second.ts'),
  makeDiff('third.ts'),
];

let pendingObservations: { target: Element; callback: ResizeObserverCallback }[] = [];
const observedTargets = new Map<Element, ResizeObserverCallback>();

class StubResizeObserver {
  private callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    observedTargets.set(target, this.callback);
    pendingObservations.push({ target, callback: this.callback });
  }
  unobserve(target: Element) {
    observedTargets.delete(target);
  }
  disconnect() {}
}

function flushObservations() {
  let rounds = 0;
  while (pendingObservations.length > 0 && rounds < 20) {
    const pending = pendingObservations;
    pendingObservations = [];
    for (const { target, callback } of pending) {
      callback([{ target } as ResizeObserverEntry], {} as ResizeObserver);
    }
    rounds += 1;
  }
}

function redeliverObservedSizes() {
  for (const [target, callback] of observedTargets) {
    if (!target.isConnected) continue;
    callback([{ target } as ResizeObserverEntry], {} as ResizeObserver);
  }
}

let originalOffsetHeight: PropertyDescriptor | undefined;
let originalGetBoundingClientRect: typeof Element.prototype.getBoundingClientRect;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(CARD_HEIGHTS, BASE_CARD_HEIGHTS);
  pendingObservations = [];
  observedTargets.clear();
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = StubResizeObserver;
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = StubResizeObserver;

  originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.getAttribute('data-virtualized-file-list') !== null) return VIEWPORT_HEIGHT;
      const fileId = this.querySelector('[data-review-file-id]')?.getAttribute('data-review-file-id');
      if (fileId) return CARD_HEIGHTS[fileId] ?? 0;
      return 0;
    },
  });

  originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 300,
      bottom: VIEWPORT_HEIGHT,
      width: 300,
      height: VIEWPORT_HEIGHT,
      toJSON: () => ({}),
    } as DOMRect;
  };
});

afterEach(async () => {
  cleanup();
  try {
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
  } finally {
    vi.useRealTimers();
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    }
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  }
});

function rowStarts(container: HTMLElement): number[] {
  const rows = Array.from(
    container.querySelectorAll<HTMLElement>('[data-virtualized-file-list] > div > [data-index]'),
  );
  return rows.map((row) => {
    const match = /translateY\((-?[\d.]+)px\)/.exec(row.style.transform);
    if (!match) throw new Error(`row wrapper missing translateY: "${row.style.transform}"`);
    return Math.round(Number(match[1]));
  });
}

function renderDiffList() {
  return render(
    createElement(DiffList, {
      diffs: DIFFS,
      expandedSet: new Set(DIFFS.map((diff) => diff.id)),
      onToggleDiff: () => {},
      onRefresh: () => {},
      refreshPending: false,
      viewMode: 'unified',
      onViewModeChange: () => {},
      richMarkdownPreview: true,
      onRichMarkdownPreviewChange: () => {},
      wordWrap: false,
      wordDiff: false,
      fileTreeVisible: false,
      jumpRequest: null,
      loadImagePreview: async () => {
        throw new Error('not used');
      },
      loadMarkdownPreview: async (diff) => ({
        diffId: diff.id,
        content: '# preview',
        size: 9,
        baseDir: null,
        maxBytes: 1024,
        reason: null,
        error: null,
      }),
    }),
  );
}

async function flushAsyncWork() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60);
  });
}

describe('ReviewTabBody virtualized file list layout', () => {
  it('keeps measured card heights when an async markdown preview settles', async () => {
    const { container } = renderDiffList();

    await act(async () => {
      container
        .querySelector('[data-virtualized-file-list]')!
        .dispatchEvent(new Event('scroll'));
      flushObservations();
    });

    expect(container.querySelector('[data-virtualized-file-list]')).toBeTruthy();
    expect(rowStarts(container)).toEqual(EXPECTED_STARTS);

    await flushAsyncWork();
    expect(container.querySelector('[data-review-markdown-preview="true"]')).toBeTruthy();

    expect(rowStarts(container)).toEqual(EXPECTED_STARTS);
  });

  it('re-measures a card through the resize observer when async content grows it', async () => {
    const { container } = renderDiffList();

    await act(async () => {
      container.querySelector('[data-virtualized-file-list]')!.dispatchEvent(new Event('scroll'));
      flushObservations();
    });
    expect(rowStarts(container)).toEqual(EXPECTED_STARTS);

    await act(async () => {
      CARD_HEIGHTS['unstaged:AGENTS.md'] = 900;
      redeliverObservedSizes();
    });
    expect(rowStarts(container)).toEqual([0, 900, 1200]);
  });
});
