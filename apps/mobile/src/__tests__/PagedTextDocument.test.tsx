// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { File } from 'expo-file-system';
import { openTextPages, searchTextPages, type TextPreviewPages } from '@/session/textPreviewPages';
import { PagedTextDocument } from '@/session/PagedTextDocument';

const captured = vi.hoisted(() => ({
  props: null as {
    text: string;
    lines?: readonly string[];
    lineNumbers?: readonly (number | null)[];
    page: { number: number; count: number };
    initialLine?: number | null;
    find: {
      open: boolean;
      query: string;
      total: number;
      current: number;
      searching?: boolean;
      failed?: boolean;
      activeRow: number | null;
      onToggle(): void;
      onQueryChange(value: string): void;
      onPrevious(): void;
      onNext(): void;
      onClose(): void;
    };
  } | null,
}));

vi.mock('expo-file-system', () => ({ FileMode: { ReadOnly: 'read' } }));

vi.mock('@/session/TextDocumentPreview', () => ({
  TextDocumentPreview: (props: NonNullable<typeof captured.props>) => {
    captured.props = props;
    return createElement(
      'div',
      {
        'data-testid': 'pagedPreview',
        'data-page': props.page.number,
        'data-initial-line': props.initialLine == null ? '' : String(props.initialLine),
        'data-line-numbers': (props.lineNumbers ?? []).map(value => (value === null ? '-' : String(value))).join(','),
        'data-find': `${props.find.current}/${props.find.total}`,
        'data-active-row': props.find.activeRow === null ? '' : String(props.find.activeRow),
      },
      props.text,
    );
  },
}));

vi.mock('@/session/PreviewChrome', () => ({
  PreviewToolbar: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  PreviewToolLabel: ({ text }: { text: string }) => createElement('span', null, text),
  PreviewIconButton: ({ label, onPress, disabled }: { label?: string; onPress?: () => void; disabled?: boolean }) =>
    createElement('button', { 'aria-label': label, disabled, onClick: onPress }),
}));
const markdownProps = vi.hoisted(() => ({ current: null as { markdown: string; targetLine?: number } | null }));
vi.mock('@/session/HtmlFileReader', () => ({ HtmlFileReader: () => null }));
vi.mock('@/session/MarkdownFileReader', () => ({
  MarkdownFileReader: (props: { markdown: string; targetLine?: number }) => {
    markdownProps.current = props;
    return createElement('div', { 'data-testid': 'pagedMarkdown', 'data-target-line': props.targetLine == null ? '' : String(props.targetLine) }, props.markdown);
  },
}));
vi.mock('@/session/DiagramDocumentPreview', () => ({ DiagramDocumentPreview: () => null }));
vi.mock('@/session/staticHtmlPreview', () => ({ startStaticHtmlPreview: vi.fn() }));
vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ ChevronLeft: () => null, ChevronRight: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }) };
});

function fixture(value: string) {
  const bytes = new TextEncoder().encode(value);
  const file = {
    size: bytes.length,
    open: () => ({
      offset: 0,
      close() {},
      readBytes(length: number) {
        return Promise.resolve(bytes.subarray(this.offset, this.offset + length));
      },
    }),
  } as unknown as File;
  return file;
}

function blockLines(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `L${String(index + 1).padStart(4, '0')} ${'x'.repeat(2040)}`);
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  captured.props = null;
  markdownProps.current = null;
  host = document.createElement('div');
  root = createRoot(host);
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.clearAllMocks();
});

function renderDocument(pages: TextPreviewPages, initialLine?: number, rendered?: 'markdown') {
  return act(async () => {
    root.render(createElement(PagedTextDocument, {
      pages,
      name: rendered === 'markdown' ? 'big.md' : 'big.txt',
      rendered,
      initialLine,
      onFailure: vi.fn(),
      showSource: vi.fn(),
    }));
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PagedTextDocument paging context', () => {
  it('numbers each page with its real file line numbers and keeps wrapped rows under the same line', async () => {
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n'));
    expect(pages.count).toBe(3);
    const firstPageLineCount = pages.first.split('\n').length - 1;
    await renderDocument(pages);
    expect(captured.props?.page).toEqual({ number: 1, count: 3 });
    expect(captured.props?.lineNumbers?.[0]).toBe(1);
    expect(captured.props?.lines?.[0]).toMatch(/^L0001 /);
    expect(captured.props?.lineNumbers?.[captured.props.lineNumbers.length - 1]).toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.nextPage"]')!.click();
    });
    await flush();
    expect(captured.props?.page.number).toBe(2);
    expect(captured.props?.lineNumbers?.[0]).toBe(firstPageLineCount + 1);
    expect(captured.props?.lines?.[0]).toBe(`L${String(firstPageLineCount + 1).padStart(4, '0')} ${'x'.repeat(2040)}`);
  });

  it('keeps one file line number across wrapped rows and hides the phantom tail', async () => {
    const pages = await openTextPages(fixture('A'.repeat(5000) + '\nsecond\n'));
    await renderDocument(pages);
    expect(captured.props?.lines).toEqual(['A'.repeat(4096), 'A'.repeat(904), 'second', '']);
    expect(captured.props?.lineNumbers).toEqual([1, null, 2, null]);
  });

  it('opens a paged document at the page and row of the requested file line', async () => {
    const lines = blockLines(70);
    await renderDocument(await openTextPages(fixture(lines.join('\n') + '\n')), 50);
    expect(captured.props?.page.number).toBe(2);
    const row = captured.props!.initialLine! - 1;
    expect(captured.props?.lineNumbers?.[row]).toBe(50);
    expect(captured.props?.lines?.[row]).toMatch(/^L0050 /);
    expect(captured.props?.text).toContain('L0050 ');
    expect(captured.props?.text).not.toContain('L0001 ');
  });

  it('reads each page only once when opening at a line on the third page', async () => {
    const file = fixture(blockLines(70).join('\n') + '\n');
    const open = vi.spyOn(file, 'open');
    await renderDocument(await openTextPages(file), 70);
    await flush();
    expect(captured.props?.page.number).toBe(3);
    expect(captured.props?.lineNumbers?.[captured.props.initialLine! - 1]).toBe(70);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('keeps the chosen source page when returning from a diagram', async () => {
    const file = fixture(blockLines(600).join('\n'));
    const pages = await openTextPages(file);
    const open = vi.spyOn(file, 'open');
    const props = { pages, name: 'big.mmd', onFailure: vi.fn(), showSource: vi.fn() };
    const render = (initialLine: number, rendered?: 'diagram') => act(async () => {
      root.render(createElement(PagedTextDocument, { ...props, initialLine, rendered }));
    });
    await render(50, 'diagram');
    expect(open).not.toHaveBeenCalled();
    await render(50);
    expect(captured.props?.page.number).toBe(2);
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.nextPage"]')!.click();
      });
      await flush();
    }
    expect(captured.props?.page.number).toBe(5);
    open.mockClear();
    await render(50, 'diagram');
    await render(50);
    expect(host.querySelector('[data-page]')?.getAttribute('data-page')).toBe('5');
    expect(open).not.toHaveBeenCalled();
    await render(70);
    expect(captured.props?.page.number).toBe(3);
  });

  it('reports a failed target page read for retry instead of showing the first page', async () => {
    const file = fixture(blockLines(600).join('\n'));
    const pages = await openTextPages(file);
    const onFailure = vi.fn();
    vi.spyOn(file, 'open').mockImplementationOnce(() => { throw new Error('EIO'); });
    await act(async () => {
      root.render(createElement(PagedTextDocument, {
        pages, name: 'big.txt', initialLine: 50, onFailure, showSource: vi.fn(),
      }));
    });
    await flush();
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="pagedPreview"]')).toBeNull();
  });

  it('passes the local source line to a rendered markdown page', async () => {
    const lines = blockLines(70);
    const pages = await openTextPages(fixture(lines.join('\n') + '\n'));
    const firstPageLines = pages.first.split('\n').length - 1;
    await renderDocument(pages, 50, 'markdown');
    await flush();
    expect(markdownProps.current?.markdown).toContain('L0050 ');
    expect(markdownProps.current?.targetLine).toBe(50 - firstPageLines);
  });

  it('searches the whole document and jumps to the matching page and row', async () => {
    const lines = blockLines(70);
    lines[49] = `L0050 UNIQUE-P3-TOKEN-4W8N1C ${'x'.repeat(2021)}`;
    const pages = await openTextPages(fixture(lines.join('\n') + '\n'));
    await renderDocument(pages);
    const toggle = captured.props!.find.onToggle;
    const changeQuery = captured.props!.find.onQueryChange;
    act(() => toggle());
    act(() => changeQuery('UNIQUE-P3-TOKEN-4W8N1C'));
    await flush(250);
    expect(captured.props?.find.total).toBe(1);
    expect(captured.props?.find.current).toBe(1);
    expect(captured.props?.find.activeRow).toBeNull();
    expect(captured.props?.page.number).toBe(1);
    act(() => captured.props!.find.onNext());
    await flush();
    expect(captured.props?.page.number).toBe(2);
    const activeRow = captured.props?.find.activeRow;
    expect(activeRow).not.toBeNull();
    expect(captured.props?.lines?.[activeRow!]).toContain('UNIQUE-P3-TOKEN-4W8N1C');
    expect(captured.props?.text).toContain('UNIQUE-P3-TOKEN-4W8N1C');
  });

  it('visits the first cross-page match before advancing to later matches', async () => {
    const lines = blockLines(100);
    lines[49] = `L0050 UNIQUE-SEARCH-TOKEN ${'x'.repeat(2020)}`;
    lines[89] = `L0090 UNIQUE-SEARCH-TOKEN ${'x'.repeat(2020)}`;
    const pages = await openTextPages(fixture(lines.join('\n') + '\n'));
    const expected = await searchTextPages(pages, 'UNIQUE-SEARCH-TOKEN');
    expect(expected.matches).toHaveLength(2);
    expect(expected.matches[0]!.page).toBeGreaterThan(0);
    expect(expected.matches[1]!.page).toBeGreaterThan(expected.matches[0]!.page);
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('UNIQUE-SEARCH-TOKEN'));
    await flush(250);
    expect(captured.props?.find.total).toBe(2);
    expect(captured.props?.find.current).toBe(1);
    expect(captured.props?.find.activeRow).toBeNull();
    expect(captured.props?.page.number).toBe(1);
    act(() => captured.props!.find.onNext());
    await flush();
    expect(captured.props?.page.number).toBe(expected.matches[0]!.page + 1);
    expect(captured.props?.find.current).toBe(1);
    expect(captured.props?.find.activeRow).not.toBeNull();
    expect(captured.props?.lines?.[captured.props.find.activeRow!]).toContain('UNIQUE-SEARCH-TOKEN');
    act(() => captured.props!.find.onNext());
    await flush();
    expect(captured.props?.page.number).toBe(expected.matches[1]!.page + 1);
    expect(captured.props?.find.current).toBe(2);
  });

  it('finds a query that crosses a wrapped row boundary in the current page', async () => {
    const pages = await openTextPages(fixture('A'.repeat(4095) + 'XY\nsecond\n'));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('XY'));
    await flush(250);
    expect(captured.props?.find.total).toBe(1);
    expect(captured.props?.find.current).toBe(1);
    expect(captured.props?.find.activeRow).toBe(0);
  });

  it('reports no matches across pages for tokens that do not exist', async () => {
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n'));
    await renderDocument(pages);
    const toggle = captured.props!.find.onToggle;
    const changeQuery = captured.props!.find.onQueryChange;
    act(() => toggle());
    act(() => changeQuery('UNIQUE-MISSING-TOKEN'));
    await flush(250);
    expect(captured.props?.find.total).toBe(0);
    expect(captured.props?.find.current).toBe(0);
    expect(captured.props?.find.failed).toBe(false);
    act(() => captured.props!.find.onClose());
    await flush();
    expect(captured.props?.find.open).toBe(false);
    expect(captured.props?.find.query).toBe('');
  });

  it('marks search as failed when page reading rejects and clears failure on a later successful query', async () => {
    const lines = blockLines(70);
    lines[49] = `L0050 RECOVERED-TOKEN ${'x'.repeat(2024)}`;
    const file = fixture(lines.join('\n') + '\n');
    const pages = await openTextPages(file);
    await renderDocument(pages);
    vi.spyOn(file, 'open').mockImplementationOnce(() => { throw new Error('EIO'); });
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('BROKEN-QUERY'));
    await flush(250);
    expect(captured.props?.find.searching).toBe(false);
    expect(captured.props?.find.failed).toBe(true);
    expect(captured.props?.find.total).toBe(0);
    expect(captured.props?.find.current).toBe(0);

    act(() => captured.props!.find.onQueryChange('RECOVERED-TOKEN'));
    expect(captured.props?.find.failed).toBe(false);
    await flush(250);
    expect(captured.props?.find.searching).toBe(false);
    expect(captured.props?.find.failed).toBe(false);
    expect(captured.props?.find.total).toBe(1);
    expect(captured.props?.find.current).toBe(1);
  });
});
