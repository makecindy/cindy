// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { File } from 'expo-file-system';
import { openTextPages, type TextPreviewPages } from '@/session/textPreviewPages';
import { PagedTextDocument } from '@/session/PagedTextDocument';
import type { TextDocumentFindController } from '@/session/TextDocumentPreview';

const captured = vi.hoisted(() => ({
  props: null as {
    text: string;
    lines?: readonly string[];
    lineNumbers?: readonly (number | null)[];
    page: { number: number; count: number };
    find: TextDocumentFindController;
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
vi.mock('@/session/HtmlFileReader', () => ({ HtmlFileReader: () => null }));
vi.mock('@/session/MarkdownFileReader', () => ({ MarkdownFileReader: () => null }));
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

function fixture(value: string, readOverride?: (offset: number, length: number, bytes: Uint8Array) => Promise<Uint8Array>) {
  const bytes = new TextEncoder().encode(value);
  const file = {
    uri: 'file:///synthetic-paged-search-fixture.txt',
    size: bytes.length,
    open: () => ({
      offset: 0,
      close() {},
      readBytes(length: number) {
        return readOverride
          ? readOverride(this.offset, length, bytes)
          : Promise.resolve(bytes.subarray(this.offset, this.offset + length));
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
  host = document.createElement('div');
  root = createRoot(host);
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.clearAllMocks();
});

function renderDocument(pages: TextPreviewPages, onFailure = vi.fn()) {
  return act(async () => {
    root.render(createElement(PagedTextDocument, {
      pages,
      name: 'big.txt',
      onFailure,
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


  it.each(['short', 'reject'] as const)('does not present a %s read after partial matches as a successful search', async mode => {
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) => {
      if (offset > 0) return mode === 'short'
        ? Promise.resolve(new Uint8Array(2))
        : Promise.reject(new Error('synthetic page read failure'));
      return Promise.resolve(bytes.subarray(offset, offset + length));
    }));
    const onFailure = vi.fn();
    await renderDocument(pages, onFailure);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(captured.props?.find).toMatchObject({
      query: 'L0001', failed: true, searching: false,
      total: 0, current: 0, activeRow: null,
    });
    expect(captured.props?.text).toBe(pages.first);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('clears a failed search on query change and distinguishes later results and zero matches', async () => {
    let rejectLaterPage = true;
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) => {
      if (offset > 0 && rejectLaterPage) return Promise.reject(new Error('synthetic page read failure'));
      return Promise.resolve(bytes.subarray(offset, offset + length));
    }));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(captured.props?.find.failed).toBe(true);

    rejectLaterPage = false;
    act(() => captured.props!.find.onQueryChange('L0002'));
    expect(captured.props?.find.failed).toBeFalsy();
    expect(captured.props?.find.searching).toBe(true);
    await flush(250);
    expect(captured.props?.find).toMatchObject({ searching: false, total: 1 });
    expect(captured.props?.find.failed).toBeFalsy();

    act(() => captured.props!.find.onQueryChange('missing'));
    await flush(250);
    expect(captured.props?.find).toMatchObject({ searching: false, total: 0 });
    expect(captured.props?.find.failed).toBeFalsy();
    act(() => captured.props!.find.onQueryChange(''));
    await flush();
    expect(captured.props?.find).toMatchObject({ query: '', searching: false });
    expect(captured.props?.find.failed).toBeFalsy();
  });

  it('does not apply a rejected read from a cancelled query to a later successful query', async () => {
    let rejectRead: ((reason: Error) => void) | undefined;
    let holdFirst = true;
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) => {
      if (offset > 0 && holdFirst) {
        holdFirst = false;
        return new Promise<Uint8Array>((_, reject) => { rejectRead = reject; });
      }
      return Promise.resolve(bytes.subarray(offset, offset + length));
    }));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(rejectRead).toBeDefined();
    expect(captured.props?.find.searching).toBe(true);

    act(() => captured.props!.find.onQueryChange('L0002'));
    await flush(250);
    expect(captured.props?.find).toMatchObject({ query: 'L0002', total: 1 });
    expect(captured.props?.find.failed).toBeFalsy();
    await act(async () => { rejectRead!(new Error('cancelled synthetic read')); });
    await flush();
    expect(captured.props?.find).toMatchObject({ query: 'L0002', searching: false, total: 1 });
    expect(captured.props?.find.failed).toBeFalsy();
  });

  it('does not retain a failure when replacing the document with the same search query', async () => {
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) =>
      offset > 0 ? Promise.reject(new Error('synthetic page read failure')) : Promise.resolve(bytes.subarray(offset, offset + length)),
    ));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(captured.props?.find.failed).toBe(true);
    const other = await openTextPages(fixture('L0001 in a different document'));
    expect(other.file.uri).toBe(pages.file.uri);
    expect(other).not.toBe(pages);
    await renderDocument(other);
    expect(captured.props?.find.failed).toBeFalsy();
    await flush(250);
    expect(captured.props?.find).toMatchObject({ query: 'L0001', searching: false, total: 1 });
    expect(captured.props?.find.failed).toBeFalsy();
    expect(captured.props?.text).toBe(other.first);
  });

  it('does not report a failure when a pending search is closed before a read rejects', async () => {
    let rejectRead: ((reason: Error) => void) | undefined;
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) =>
      offset > 0
        ? new Promise<Uint8Array>((_, reject) => { rejectRead = reject; })
        : Promise.resolve(bytes.subarray(offset, offset + length)),
    ));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(rejectRead).toBeDefined();
    act(() => captured.props!.find.onClose());
    await act(async () => { rejectRead!(new Error('cancelled synthetic read')); });
    await flush();
    expect(captured.props?.find).toMatchObject({ open: false, query: '' });
    expect(captured.props?.find.failed).toBeFalsy();
    act(() => captured.props!.find.onToggle());
    await flush();
    expect(captured.props?.find).toMatchObject({ open: true, query: '', searching: false, total: 0 });
    expect(captured.props?.find.failed).toBeFalsy();
  });


  it('ignores a late rejected search read from a replaced document', async () => {
    let rejectRead: ((reason: Error) => void) | undefined;
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) =>
      offset > 0
        ? new Promise<Uint8Array>((_, reject) => { rejectRead = reject; })
        : Promise.resolve(bytes.subarray(offset, offset + length)),
    ));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(rejectRead).toBeDefined();
    const other = await openTextPages(fixture('L0001 other'));
    await renderDocument(other);
    await flush(250);
    expect(captured.props?.find.total).toBe(1);
    await act(async () => { rejectRead!(new Error('cancelled synthetic read')); });
    await flush();
    expect(captured.props?.find).toMatchObject({ query: 'L0001', searching: false, total: 1 });
    expect(captured.props?.find.failed).toBeFalsy();
  });

  it('clears a reported failure when the search is emptied or closed', async () => {
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) =>
      offset > 0 ? Promise.reject(new Error('synthetic page read failure')) : Promise.resolve(bytes.subarray(offset, offset + length)),
    ));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(captured.props?.find.failed).toBe(true);
    act(() => captured.props!.find.onQueryChange(''));
    await flush();
    expect(captured.props?.find).toMatchObject({ query: '', searching: false, total: 0 });
    expect(captured.props?.find.failed).toBeFalsy();

    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(captured.props?.find.failed).toBe(true);
    act(() => captured.props!.find.onClose());
    await flush();
    act(() => captured.props!.find.onToggle());
    await flush();
    expect(captured.props?.find).toMatchObject({ query: '', searching: false, total: 0 });
    expect(captured.props?.find.failed).toBeFalsy();
  });


  it('does not expose a hidden failure and starts a fresh result after reopening the same query', async () => {
    let rejectLaterPage = true;
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) => {
      if (offset > 0 && rejectLaterPage) return Promise.reject(new Error('synthetic page read failure'));
      return Promise.resolve(bytes.subarray(offset, offset + length));
    }));
    await renderDocument(pages);
    act(() => captured.props!.find.onToggle());
    act(() => captured.props!.find.onQueryChange('L0001'));
    await flush(250);
    expect(captured.props?.find.failed).toBe(true);

    act(() => captured.props!.find.onToggle());
    expect(captured.props?.find).toMatchObject({ open: false, query: 'L0001' });
    expect(captured.props?.find.failed).toBeFalsy();
    rejectLaterPage = false;
    act(() => captured.props!.find.onToggle());
    expect(captured.props?.find.failed).toBeFalsy();
    expect(captured.props?.find.searching).toBe(true);
    await flush(250);
    expect(captured.props?.find).toMatchObject({ open: true, query: 'L0001', searching: false, total: 1 });
    expect(captured.props?.find.failed).toBeFalsy();
  });

  it('keeps ordinary page read failures on the existing document failure callback', async () => {
    const pages = await openTextPages(fixture(blockLines(70).join('\n') + '\n', (offset, length, bytes) =>
      offset > 0 ? Promise.reject(new Error('synthetic page read failure')) : Promise.resolve(bytes.subarray(offset, offset + length)),
    ));
    const onFailure = vi.fn();
    await renderDocument(pages, onFailure);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.nextPage"]')!.click();
    });
    await flush();
    expect(onFailure).toHaveBeenCalledOnce();
    expect(captured.props?.find.failed).toBeFalsy();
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
    expect(captured.props?.find.failed).toBeFalsy();
    act(() => captured.props!.find.onClose());
    await flush();
    expect(captured.props?.find.open).toBe(false);
    expect(captured.props?.find.query).toBe('');
  });
});
