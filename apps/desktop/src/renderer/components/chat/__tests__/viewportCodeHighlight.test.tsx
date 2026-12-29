// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  shortcutHandler: null as ((event: KeyboardEvent) => boolean) | null,
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-user' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut: (_id: string, handler: (event: KeyboardEvent) => boolean) => {
    mocks.shortcutHandler = handler;
  },
}));
vi.mock('@/components/find-in-page/findInPageOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../find-in-page/findInPageOwnership')>()),
  isFindInPageClaimed: () => false,
}));

import { MarkdownRenderer } from '../MarkdownRenderer';
import { FindInPageBar } from '../../find-in-page/FindInPageBar';
import { VIEWPORT_HIGHLIGHT_ATTR, VIEWPORT_HIGHLIGHT_MIN_CHARS } from '../rehypeHighlightShared';
import {
  buildLineStarts,
  CODE_HIGHLIGHT_PRIORITY,
  computeHighlightSegments,
  extractHighlightSpans,
  MAX_HIGHLIGHT_LINE_CHARS,
  MAX_VIEWPORT_SLICE_CHARS,
  refreshViewportHighlightThemeStyles,
} from '../viewportCodeHighlight';

class MockHighlight {
  priority = 0;
  readonly ranges = new Set<AbstractRange>();

  add(range: AbstractRange) {
    this.ranges.add(range);
    return this;
  }

  delete(range: AbstractRange) {
    return this.ranges.delete(range);
  }

  get size() {
    return this.ranges.size;
  }
}

let registry: Map<string, MockHighlight>;
let originalCss: unknown;
let originalHighlight: unknown;

function makeLargeTsCode(linesCount = 1200): string {
  const lines = new Array<string>(linesCount);
  for (let i = 0; i < linesCount; i += 1) {
    lines[i] = `export function computeItem_${i}(count: number): string { return "needle_${i}_" + count; }`;
  }
  return lines.join('\n') + '\n';
}

beforeEach(() => {
  registry = new Map<string, MockHighlight>();
  originalCss = (globalThis as Record<string, unknown>).CSS;
  originalHighlight = (globalThis as Record<string, unknown>).Highlight;
  (globalThis as Record<string, unknown>).CSS = { highlights: registry };
  (globalThis as Record<string, unknown>).Highlight = MockHighlight;
});

afterEach(() => {
  cleanup();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-theme');
  document.querySelectorAll('style[data-cindy-code-highlights]').forEach((el) => el.remove());
  document.querySelectorAll('style[data-test-hljs]').forEach((el) => el.remove());
  (globalThis as Record<string, unknown>).CSS = originalCss;
  (globalThis as Record<string, unknown>).Highlight = originalHighlight;
  mocks.shortcutHandler = null;
});

describe('viewportCodeHighlight', () => {
  it('skips ultra-long minified lines while highlighting normal lines and capping slice size', () => {
    const minified = 'const huge = "' + 'a'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 500) + '";\n';
    const text = 'const top = 1;\n' + minified + 'const bottom = 2;\n';
    const starts = buildLineStarts(text);
    expect(starts).toHaveLength(3);

    const segments = computeHighlightSegments(text.length, starts, 0, 2, 0);
    expect(segments).toEqual([
      { start: starts[0], end: starts[1] },
      { start: starts[2], end: text.length },
    ]);

    const hugeMultiLine = 'const x = 1;\n'.repeat(5000);
    const hugeStarts = buildLineStarts(hugeMultiLine);
    const capped = computeHighlightSegments(hugeMultiLine.length, hugeStarts, 0, 4999, 0);
    const totalChars = capped.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_VIEWPORT_SLICE_CHARS);
    expect(totalChars).toBeGreaterThan(0);
  });

  it('extracts non-overlapping token spans including nested template substitutions', () => {
    const sample = 'const msg = `hello ${name}`; // comment';
    const spans = extractHighlightSpans('ts', sample, 100);
    expect(spans.some((s) => s.highlightName === 'cindy-code-keyword' && sample.slice(s.start - 100, s.end - 100) === 'const')).toBe(true);
    expect(spans.some((s) => s.highlightName === 'cindy-code-string')).toBe(true);
    expect(spans.some((s) => s.highlightName === 'cindy-code-subst')).toBe(true);
    expect(spans.some((s) => s.highlightName === 'cindy-code-comment')).toBe(true);
    for (let i = 1; i < spans.length; i += 1) {
      expect(spans[i].start).toBeGreaterThanOrEqual(spans[i - 1].end);
    }
  });

  it('renders a large closed code block with zero syntax spans and registers windowed CSS.highlights', () => {
    const code = makeLargeTsCode(600);
    expect(code.length).toBeGreaterThan(VIEWPORT_HIGHLIGHT_MIN_CHARS);

    const { container, unmount } = render(
      <MarkdownRenderer workingDir="" content={'```ts\n' + code + '```'} />,
    );

    const codeEl = container.querySelector('pre code') as HTMLElement;
    expect(codeEl).not.toBeNull();
    expect(codeEl.getAttribute(VIEWPORT_HIGHLIGHT_ATTR)).toBe('ts');
    expect(codeEl.querySelectorAll('span')).toHaveLength(0);
    expect(codeEl.childNodes).toHaveLength(1);
    expect(codeEl.textContent).toBe(code);

    const keywordHighlight = registry.get('cindy-code-keyword');
    expect(keywordHighlight).toBeDefined();
    expect(keywordHighlight!.priority).toBe(CODE_HIGHLIGHT_PRIORITY);
    expect(keywordHighlight!.size).toBeGreaterThan(0);
    for (const range of keywordHighlight!.ranges) {
      expect(range.startContainer).toBe(codeEl.firstChild);
      expect(range.endOffset).toBeLessThan(code.length / 2);
    }

    unmount();
    expect(registry.size).toBe(0);
  });

  it('coexists with FindInPageBar CSS.highlights with lower priority and independent cleanup', async () => {
    const code = makeLargeTsCode(400);
    const { container } = render(
      <div>
        <FindInPageBar />
        <main>
          <MarkdownRenderer workingDir="" content={'```ts\n' + code + '```'} />
        </main>
      </div>,
    );

    expect(registry.get('cindy-code-keyword')?.priority).toBe(CODE_HIGHLIGHT_PRIORITY);

    await act(async () => {
      expect(mocks.shortcutHandler?.(new KeyboardEvent('keydown'))).toBe(true);
      await Promise.resolve();
    });
    const searchInput = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'needle_5_' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    const findMatch = registry.get('cindy-find-in-page-match');
    const findActive = registry.get('cindy-find-in-page-active');
    const codeKeyword = registry.get('cindy-code-keyword');

    expect(findMatch).toBeDefined();
    expect(findActive).toBeDefined();
    expect(codeKeyword).toBeDefined();
    expect(codeKeyword!.priority).toBeLessThan(findMatch!.priority);
    expect(findMatch!.priority).toBeLessThan(findActive!.priority);

    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(registry.has('cindy-find-in-page-match')).toBe(false);
    expect(registry.has('cindy-code-keyword')).toBe(true);
    expect(container.querySelector('pre code')?.querySelectorAll('span')).toHaveLength(0);
  });

  it('refreshes ::highlight stylesheet rules when switching light and dark themes', async () => {
    const themeCss = document.createElement('style');
    themeCss.setAttribute('data-test-hljs', 'true');
    themeCss.textContent = `
      .hljs-keyword { color: rgb(215, 58, 73); }
      .dark .hljs-keyword { color: rgb(255, 123, 114); }
      [data-theme='solarized-light'] .hljs-keyword { color: rgb(108, 113, 196); }
    `;
    document.head.appendChild(themeCss);

    const code = makeLargeTsCode(400);
    render(<MarkdownRenderer workingDir="" content={'```ts\n' + code + '```'} />);

    const styleEl = document.head.querySelector('style[data-cindy-code-highlights="true"]');
    expect(styleEl).not.toBeNull();
    expect(styleEl!.textContent).toContain('::highlight(cindy-code-keyword) { color: rgb(215, 58, 73); }');

    document.documentElement.classList.add('dark');
    await waitFor(() => {
      expect(styleEl!.textContent).toContain('::highlight(cindy-code-keyword) { color: rgb(255, 123, 114); }');
    });

    document.documentElement.classList.remove('dark');
    document.documentElement.setAttribute('data-theme', 'solarized-light');
    refreshViewportHighlightThemeStyles(document);
    expect(styleEl!.textContent).toContain('::highlight(cindy-code-keyword) { color: rgb(108, 113, 196); }');
  });

  it('keeps other viewport-highlighted code blocks active when one unmounts', () => {
    const codeA = makeLargeTsCode(400);
    const codeB = makeLargeTsCode(400).replaceAll('computeItem', 'computeOther');

    const viewA = render(<MarkdownRenderer workingDir="" content={'```ts\n' + codeA + '```'} />);
    const viewB = render(<MarkdownRenderer workingDir="" content={'```ts\n' + codeB + '```'} />);

    const combinedCount = registry.get('cindy-code-keyword')!.size;
    expect(combinedCount).toBeGreaterThan(0);

    viewA.unmount();
    const afterUnmountACount = registry.get('cindy-code-keyword')!.size;
    expect(afterUnmountACount).toBeGreaterThan(0);
    expect(afterUnmountACount).toBeLessThan(combinedCount);

    viewB.unmount();
    expect(registry.has('cindy-code-keyword')).toBe(false);
  });

  it('updates highlighted ranges when scrolling through a tall code block and clears when offscreen', async () => {
    const code = makeLargeTsCode(1000);
    let currentCodeTop = 0;
    const codeHeight = 20_000;

    const { container } = render(
      <div data-testid="scroller" style={{ overflowY: 'auto', height: '400px' }}>
        <MarkdownRenderer workingDir="" content={'```ts\n' + code + '```'} />
      </div>,
    );

    const scroller = container.querySelector('[data-testid="scroller"]') as HTMLElement;
    const codeEl = container.querySelector('pre code') as HTMLElement;
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, 800, 400),
    );
    vi.spyOn(codeEl, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, currentCodeTop, 800, codeHeight),
    );

    currentCodeTop = -10_000;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      const ranges = [...(registry.get('cindy-code-keyword')?.ranges ?? [])];
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges[0].startOffset).toBeGreaterThan(code.length * 0.35);
      expect(ranges[ranges.length - 1].endOffset).toBeLessThan(code.length * 0.7);
    });

    currentCodeTop = -25_000;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      expect(registry.has('cindy-code-keyword')).toBe(false);
    });
  });

  it('preserves full verbatim code selection and copy on viewport-highlighted blocks', () => {
    const code = makeLargeTsCode(400);
    const { container } = render(
      <MarkdownRenderer workingDir="" content={'```ts\n' + code + '```'} />,
    );
    const codeEl = container.querySelector('pre code') as HTMLElement;
    const textNode = codeEl.firstChild as Text;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 30);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toBe(code.slice(0, 30));
    selection.removeAllRanges();
  });
});
