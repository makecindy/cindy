// @vitest-environment jsdom
import { createElement, forwardRef, memo, useEffect, useImperativeHandle, useMemo, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TextDocumentPreview,
  type TextDocumentFindController,
  type TextDocumentPage,
} from '@/session/TextDocumentPreview';
import { DEFAULT_READER_DISPLAY } from '@cindy/maker-shared/reader-display';
import { ReaderDisplayContext } from '@/session/readerMetrics';

const state = vi.hoisted(() => ({
  list: null as { data?: readonly string[]; extraData?: unknown } | null,
  clipboard: vi.fn<(text: string) => Promise<void>>(),
  scrollCalls: [] as Array<{ index: number; viewPosition?: number; animated?: boolean }>,
  listMountCount: 0,
  renderItemCount: 0,
}));

vi.mock('@legendapp/list/react-native', () => {
  const MemoizedCell = memo(function MemoizedCell({
    itemKey,
    data,
    extraData,
    renderItem,
    index,
    item,
  }: {
    itemKey: string;
    data: readonly string[];
    extraData: unknown;
    renderItem: (info: { item: string; index: number }) => ReactNode;
    index: number;
    item: string;
  }) {
    const rendered = useMemo(() => {
      state.renderItemCount += 1;
      return renderItem({ item, index });
    }, [itemKey, data, extraData]);
    return createElement('div', { 'data-row': index }, rendered);
  });

  return {
    LegendList: forwardRef(
      (
        props: {
          data: readonly string[];
          extraData?: unknown;
          keyExtractor?: (item: string, index: number) => string;
          onLoad?: () => void;
          renderItem: (info: { item: string; index: number }) => ReactNode;
        },
        ref,
      ) => {
        state.list = props;
        useImperativeHandle(ref, () => ({
          scrollToIndex: (options: { index: number; viewPosition?: number; animated?: boolean }) => {
            state.scrollCalls.push(options);
          },
        }));
        useEffect(() => {
          state.listMountCount += 1;
          props.onLoad?.();
        }, []);
        return createElement(
          'div',
          null,
          props.data.map((item, index) => {
            const itemKey = props.keyExtractor ? props.keyExtractor(item, index) : String(index);
            return createElement(MemoizedCell, {
              key: itemKey,
              itemKey,
              data: props.data,
              extraData: props.extraData,
              renderItem: props.renderItem,
              index,
              item,
            });
          }),
        );
      },
    ),
  };
});

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID, style }: { children?: ReactNode; testID?: string; style?: unknown }) => {
    const flat = Object.assign({}, ...[style].flat(Infinity)) as { backgroundColor?: string; fontSize?: number; lineHeight?: number };
    return createElement('div', {
      'data-testid': testID,
      'data-bg': flat.backgroundColor,
      'data-font-size': flat.fontSize,
      'data-line-height': flat.lineHeight,
    }, children);
  };
  return {
    View,
    Text: View,
    TextInput: ({
      value,
      onChangeText,
      onSubmitEditing,
    }: {
      value?: string;
      onChangeText?: (value: string) => void;
      onSubmitEditing?: () => void;
    }) =>
      createElement('input', {
        value,
        onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
        onKeyDown: (event: { key: string }) => {
          if (event.key === 'Enter') onSubmitEditing?.();
        },
      }),
    ScrollView: View,
    Alert: {},
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});

vi.mock('@/components/AppText', async () => ({
  Text: (await import('react-native')).Text,
  TextInput: (await import('react-native')).TextInput,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('lucide-react-native', () => ({
  Copy: () => null,
  Search: () => null,
  WrapText: () => null,
  ListOrdered: () => null,
  ChevronLeft: () => null,
  ChevronRight: () => null,
  X: () => null,
}));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.darkColors }), useThemedStyles: (make: any) => make(tokens.darkColors) };
});

vi.mock('@/session/messageActions', () => ({
  writeClipboardText: state.clipboard,
}));

vi.mock('@/session/PreviewChrome', () => ({
  PreviewToolbar: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  PreviewIconButton: ({ label, onPress, disabled }: { label?: string; onPress?: () => void; disabled?: boolean }) =>
    createElement('button', { 'aria-label': label, disabled, onClick: onPress }),
}));

const LINE_COUNT = 3000;
const LINES = Array.from({ length: LINE_COUNT }, (_, index) => `line-${String(index).padStart(4, '0')}-${'x'.repeat(40)}`);
const joined = LINES.join('\n');
const LONG_LINE = 'x'.repeat(5_000);

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.list = null;
  state.scrollCalls = [];
  state.listMountCount = 0;
  state.renderItemCount = 0;
  state.clipboard.mockReset();
  state.clipboard.mockResolvedValue(undefined);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); });

async function renderPreview(props: {
  text: string;
  lines?: readonly string[];
  initialLine?: number | null;
  lineNumbers?: readonly (number | null)[];
  find?: TextDocumentFindController;
  page?: TextDocumentPage;
}) {
  await act(async () => { root.render(createElement(TextDocumentPreview, props)); });
}

describe('TextDocumentPreview lines contract', () => {
  it('renders every provided line without any truncation notice', async () => {
    await renderPreview({ text: joined, lines: LINES });
    expect(state.list?.data).toHaveLength(LINE_COUNT);
    expect(host.textContent).not.toContain('groupChat.server.attachmentPreviewTruncated');
    expect(host.textContent).not.toContain('files.preview.truncatedLongLines');
  });

  it('shortens overlong lines with the file notice instead of the chat one', async () => {
    await renderPreview({ text: `${LONG_LINE}\ntail`, lines: [LONG_LINE, 'tail'] });
    expect(host.textContent).toContain('files.preview.truncatedLongLines');
    expect(host.textContent).not.toContain('groupChat.server.attachmentPreviewTruncated');
    expect(state.list?.data).toEqual([LONG_LINE.slice(0, 4_096), 'tail']);
  });

  it('keeps the string preview capped with the chat truncation notice', async () => {
    await renderPreview({ text: joined });
    expect(state.list?.data).toHaveLength(2000);
    expect(host.textContent).toContain('groupChat.server.attachmentPreviewTruncated');
  });

  it('restyles rows already on screen when only the reading options change', async () => {
    const lines = ['alpha', 'beta'];
    const show = (display: Partial<typeof DEFAULT_READER_DISPLAY>) => act(async () => {
      root.render(createElement(
        ReaderDisplayContext.Provider,
        { value: { ...DEFAULT_READER_DISPLAY, ...display } },
        createElement(TextDocumentPreview, { text: 'alpha\nbeta', lines }),
      ));
    });
    const metrics = () => Array.from(host.querySelectorAll('[data-row] [data-font-size]'), (node) => ({
      size: Number(node.getAttribute('data-font-size')),
      line: Number(node.getAttribute('data-line-height')),
    }));
    await show({});
    const initial = metrics();
    expect(initial).toHaveLength(4);
    await show({ fontScale: 1.5 });
    const larger = metrics();
    larger.forEach((row, index) => {
      expect(row.size).toBeCloseTo(initial[index]!.size * 1.5);
      expect(row.line).toBeGreaterThan(initial[index]!.line);
    });
    await show({ fontScale: 1.5, lineSpacing: 'loose' });
    metrics().forEach((row, index) => {
      expect(row.size).toBe(larger[index]!.size);
      expect(row.line).toBeGreaterThan(larger[index]!.line);
    });
    expect(state.listMountCount).toBe(1);
  });

  it('copies the full text when lines are provided', async () => {
    await renderPreview({ text: joined, lines: LINES });
    const copy = host.querySelector<HTMLButtonElement>('button[aria-label="message.renderer.copyDetailContent"]');
    await act(async () => { copy!.click(); });
    expect(state.clipboard).toHaveBeenCalledExactlyOnceWith(joined);
  });

  it('renders provided file line numbers instead of row indexes', async () => {
    await renderPreview({ text: joined, lines: ['first', 'second', 'third'], lineNumbers: [10, null, 11] });
    expect(host.textContent).toBe('10firstsecond11third');
  });

  it('lets a paged document drive find state and highlights the active row', async () => {
    const onToggle = vi.fn();
    const onQueryChange = vi.fn();
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const onClose = vi.fn();
    const find: TextDocumentFindController = {
      open: true,
      query: 'needle',
      total: 3,
      current: 2,
      activeRow: 1,
      onToggle,
      onQueryChange,
      onPrevious,
      onNext,
      onClose,
    };
    await renderPreview({ text: joined, lines: LINES, find });
    expect(host.textContent).toContain('2/3');
    expect(host.querySelectorAll('[data-bg]')).toHaveLength(1);
    const field = host.querySelector<HTMLInputElement>('input')!;
    expect(field.value).toBe('needle');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'other');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onQueryChange).toHaveBeenCalledWith('other');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.next"]')!.click();
      host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.previous"]')!.click();
      host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.close"]')!.click();
      host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.find"]')!.click();
    });
    expect(onNext).toHaveBeenCalledOnce();
    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('labels paged copy as current page and confirms which page was copied', async () => {
    await renderPreview({ text: joined, lines: LINES, page: { number: 2, count: 40 } });
    expect(host.querySelector('button[aria-label="message.renderer.copyDetailContent"]')).toBeNull();
    const copy = host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.copyCurrentPage"]');
    expect(copy).not.toBeNull();
    await act(async () => { copy!.click(); });
    expect(state.clipboard).toHaveBeenCalledExactlyOnceWith(joined);
    expect(host.textContent).toContain('message.attachmentPreview.copyCurrentPageDone');
  });

  it('finds Turkish dotted-I sequences in inline preview under Apple CFStringLowercase quirks', async () => {
    const original = String.prototype.toLocaleLowerCase;
    const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
      if (locales !== undefined) return original.call(this, locales);
      let result = '';
      for (let index = 0; index < this.length;) {
        if (this[index] === 'I' && this[index + 1] === '\u0307') {
          result += 'i';
          index += 2;
          if (index < this.length) {
            const codePoint = this.codePointAt(index)!;
            const width = codePoint > 0xffff ? 2 : 1;
            result += this.slice(index, index + width);
            index += width;
          }
          continue;
        }
        const next = this.indexOf('I\u0307', index);
        const end = next === -1 ? this.length : next;
        result += original.call(this.slice(index, end).replace(/I/g, '\u0131'), 'tr');
        index = end;
      }
      return result;
    });
    try {
      await renderPreview({ text: 'probe: I\u0307X only' });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="message.attachmentPreview.find"]')!.click();
      });
      const setQuery = async (value: string) => {
        const field = host.querySelector<HTMLInputElement>('input')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };
      await setQuery('ix');
      expect(host.textContent).toContain('1/1');
      await setQuery('x');
      expect(host.textContent).toContain('1/1');
      await setQuery('I\u0307X');
      expect(host.textContent).toContain('1/1');
      await setQuery('ı');
      expect(host.textContent).toContain('0/0');
    } finally {
      lower.mockRestore();
    }
  });
});

describe('TextDocumentPreview inline find navigation', () => {
  const FIND_LINES = Array.from({ length: 260 }, (_, index) =>
    index === 119
      ? 'first match: needle alpha'
      : index === 239
        ? 'second match: needle beta'
        : `line-${index + 1}`,
  );
  const FIND_TEXT = FIND_LINES.join('\n');

  const clickButton = async (label: string) => {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });
  };

  const setFindQuery = async (value: string) => {
    const field = host.querySelector<HTMLInputElement>('input');
    expect(field).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field!, value);
      field!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const pressFindEnter = async () => {
    const field = host.querySelector<HTMLInputElement>('input');
    expect(field).not.toBeNull();
    await act(async () => {
      field!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  };

  const highlightedRows = () =>
    Array.from(host.querySelectorAll('[data-bg]'))
      .map((node) => Number(node.closest('[data-row]')?.getAttribute('data-row')));

  it('scrolls to match 1 on query input, re-scrolls when refined query stays on the same row, and does not scroll on no matches', async () => {
    await renderPreview({ text: FIND_TEXT, lines: FIND_LINES });
    state.scrollCalls = [];

    await clickButton('message.attachmentPreview.find');
    expect(state.scrollCalls).toEqual([]);

    await setFindQuery('needle');
    expect(host.textContent).toContain('1/2');
    expect(highlightedRows()).toEqual([119]);
    expect(state.scrollCalls).toEqual([{ index: 119, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await setFindQuery('needle a');
    expect(host.textContent).toContain('1/1');
    expect(highlightedRows()).toEqual([119]);
    expect(state.scrollCalls).toEqual([{ index: 119, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await setFindQuery('no-such-match');
    expect(host.textContent).toContain('0/0');
    expect(highlightedRows()).toEqual([]);
    expect(state.scrollCalls).toEqual([]);
  });

  it('advances from match 1 to match 2 on first Enter or Next, and keeps single match stable', async () => {
    await renderPreview({ text: FIND_TEXT, lines: FIND_LINES });
    await clickButton('message.attachmentPreview.find');
    await setFindQuery('needle');
    expect(host.textContent).toContain('1/2');
    expect(state.scrollCalls).toEqual([{ index: 119, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await pressFindEnter();
    expect(host.textContent).toContain('2/2');
    expect(highlightedRows()).toEqual([239]);
    expect(state.scrollCalls).toEqual([{ index: 239, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.next');
    expect(host.textContent).toContain('1/2');
    expect(highlightedRows()).toEqual([119]);
    expect(state.scrollCalls).toEqual([{ index: 119, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.previous');
    expect(host.textContent).toContain('2/2');
    expect(highlightedRows()).toEqual([239]);
    expect(state.scrollCalls).toEqual([{ index: 239, viewPosition: 0.3, animated: false }]);

    await setFindQuery('needle alpha');
    expect(host.textContent).toContain('1/1');
    state.scrollCalls = [];
    await pressFindEnter();
    await clickButton('message.attachmentPreview.next');
    await clickButton('message.attachmentPreview.previous');
    expect(host.textContent).toContain('1/1');
    expect(highlightedRows()).toEqual([119]);
    expect(state.scrollCalls).toEqual([
      { index: 119, viewPosition: 0.3, animated: false },
      { index: 119, viewPosition: 0.3, animated: false },
      { index: 119, viewPosition: 0.3, animated: false },
    ]);
  });

  it('clears highlight when toggled closed and restores saved match position when reopened', async () => {
    await renderPreview({ text: FIND_TEXT, lines: FIND_LINES });
    await clickButton('message.attachmentPreview.find');
    await setFindQuery('needle');
    await pressFindEnter();
    expect(host.textContent).toContain('2/2');
    expect(highlightedRows()).toEqual([239]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.find');
    expect(host.querySelector('input')).toBeNull();
    expect(highlightedRows()).toEqual([]);
    expect(state.scrollCalls).toEqual([]);

    await clickButton('message.attachmentPreview.find');
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('needle');
    expect(host.textContent).toContain('2/2');
    expect(highlightedRows()).toEqual([239]);
    expect(state.scrollCalls).toEqual([{ index: 239, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.close');
    expect(host.querySelector('input')).toBeNull();
    expect(highlightedRows()).toEqual([]);
    expect(state.scrollCalls).toEqual([]);

    await clickButton('message.attachmentPreview.find');
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('');
    expect(host.textContent).toContain('0/0');
    expect(state.scrollCalls).toEqual([]);
  });

  it('preserves active inline match across word-wrap toggles without jumping back to initialLine', async () => {
    await renderPreview({ text: FIND_TEXT, lines: FIND_LINES, initialLine: 15 });
    expect(state.scrollCalls).toEqual([{ index: 14, viewPosition: 0.3, animated: false }]);

    await clickButton('message.attachmentPreview.find');
    await setFindQuery('needle');
    await pressFindEnter();
    expect(highlightedRows()).toEqual([239]);

    const mountsBefore = state.listMountCount;
    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.wrap');
    expect(state.listMountCount).toBe(mountsBefore + 1);
    expect(state.scrollCalls).toEqual([{ index: 239, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.wrap');
    expect(state.listMountCount).toBe(mountsBefore + 2);
    expect(state.scrollCalls).toEqual([{ index: 239, viewPosition: 0.3, animated: false }]);
  });

  it('keeps initialLine behavior unchanged and never pulls manual scroll back when find is closed', async () => {
    await renderPreview({ text: FIND_TEXT, lines: FIND_LINES, initialLine: 15 });
    expect(state.scrollCalls).toEqual([{ index: 14, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.wrap');
    expect(state.scrollCalls).toEqual([]);

    await renderPreview({ text: FIND_TEXT, lines: [...FIND_LINES], initialLine: 15 });
    expect(state.scrollCalls).toEqual([]);

    await clickButton('message.attachmentPreview.find');
    await setFindQuery('needle');
    await clickButton('message.attachmentPreview.find');
    state.scrollCalls = [];
    const updatedLines = ['updated top', ...FIND_LINES.slice(1)];
    await renderPreview({ text: updatedLines.join('\n'), lines: updatedLines });
    expect(state.scrollCalls).toEqual([]);
  });

  it('matches external find scroll behavior on content updates without pulling back unrelated rerenders', async () => {
    await renderPreview({ text: FIND_TEXT, lines: FIND_LINES });
    await clickButton('message.attachmentPreview.find');
    await setFindQuery('needle');
    await pressFindEnter();
    expect(host.textContent).toContain('2/2');

    state.scrollCalls = [];
    await renderPreview({ text: FIND_TEXT, lines: [...FIND_LINES] });
    expect(state.scrollCalls).toEqual([]);

    const oneMatchLines = Array.from({ length: 80 }, (_, index) =>
      index === 50 ? 'single updated needle' : `fresh-${index}`,
    );
    await renderPreview({ text: oneMatchLines.join('\n'), lines: oneMatchLines });
    expect(host.textContent).toContain('1/1');
    expect(highlightedRows()).toEqual([50]);
    expect(state.scrollCalls).toEqual([{ index: 50, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    const noMatchLines = Array.from({ length: 40 }, (_, index) => `plain-${index}`);
    await renderPreview({ text: noMatchLines.join('\n'), lines: noMatchLines });
    expect(host.textContent).toContain('0/0');
    expect(highlightedRows()).toEqual([]);
    expect(state.scrollCalls).toEqual([]);
  });

  it('updates same-screen row highlights and line numbers across inline find, Enter, line-number toggle, wrap toggle, toggle-close, reopen, and X close with text-only input', async () => {
    await renderPreview({ text: 'needle alpha\nneedle beta\nother' });
    const rowTexts = () =>
      Array.from(host.querySelectorAll('[data-row]')).map((node) => node.textContent);
    expect(highlightedRows()).toEqual([]);
    expect(rowTexts()).toEqual(['1needle alpha', '2needle beta', '3other']);

    await clickButton('message.attachmentPreview.find');
    await setFindQuery('needle');
    expect(host.textContent).toContain('1/2');
    expect(highlightedRows()).toEqual([0]);

    await pressFindEnter();
    expect(host.textContent).toContain('2/2');
    expect(highlightedRows()).toEqual([1]);

    await clickButton('message.attachmentPreview.lineNumbers');
    expect(rowTexts()).toEqual(['needle alpha', 'needle beta', 'other']);
    expect(highlightedRows()).toEqual([1]);

    await clickButton('message.attachmentPreview.lineNumbers');
    expect(rowTexts()).toEqual(['1needle alpha', '2needle beta', '3other']);
    expect(highlightedRows()).toEqual([1]);

    const stableExtraData = state.list?.extraData;
    state.renderItemCount = 0;
    await renderPreview({ text: 'needle alpha\nneedle beta\nother' });
    expect(state.list?.extraData).toBe(stableExtraData);
    expect(state.renderItemCount).toBe(0);

    await clickButton('message.renderer.copyDetailContent');
    expect(state.list?.extraData).toBe(stableExtraData);
    expect(state.renderItemCount).toBe(0);

    await clickButton('message.attachmentPreview.wrap');
    expect(highlightedRows()).toEqual([1]);

    await clickButton('message.attachmentPreview.find');
    expect(host.querySelector('input')).toBeNull();
    expect(highlightedRows()).toEqual([]);

    await clickButton('message.attachmentPreview.find');
    expect(highlightedRows()).toEqual([1]);

    await clickButton('message.attachmentPreview.close');
    expect(host.querySelector('input')).toBeNull();
    expect(highlightedRows()).toEqual([]);
  });

  it('refreshes paged rows on activeRow and line-number toggles while avoiding redraws on unrelated rerenders', async () => {
    const makeFind = (activeRow: number | null): TextDocumentFindController => ({
      open: true,
      query: 'needle',
      total: 2,
      current: activeRow == null ? 0 : activeRow === 40 ? 1 : 2,
      activeRow,
      onToggle: vi.fn(),
      onQueryChange: vi.fn(),
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      onClose: vi.fn(),
    });
    const pagedLines = ['needle alpha', 'needle beta', 'other'];
    const pagedLineNumbers = [101, 102, 103];
    const pagedText = pagedLines.join('\n');
    const rowTexts = () =>
      Array.from(host.querySelectorAll('[data-row]')).map((node) => node.textContent);

    await renderPreview({
      text: pagedText,
      lines: pagedLines,
      lineNumbers: pagedLineNumbers,
      initialLine: 2,
      find: makeFind(0),
    });
    expect(highlightedRows()).toEqual([0]);
    expect(rowTexts()).toEqual(['101needle alpha', '102needle beta', '103other']);
    expect(state.scrollCalls.every((call) => call.index === 0)).toBe(true);
    expect(state.scrollCalls.length).toBeGreaterThanOrEqual(1);

    const stablePagedExtra = state.list?.extraData;
    state.renderItemCount = 0;
    await renderPreview({
      text: pagedText,
      lines: pagedLines,
      lineNumbers: pagedLineNumbers,
      initialLine: 2,
      find: makeFind(0),
    });
    expect(state.list?.extraData).toBe(stablePagedExtra);
    expect(state.renderItemCount).toBe(0);

    await renderPreview({
      text: pagedText,
      lines: pagedLines,
      lineNumbers: pagedLineNumbers,
      initialLine: 2,
      find: makeFind(1),
    });
    expect(highlightedRows()).toEqual([1]);

    await clickButton('message.attachmentPreview.lineNumbers');
    expect(rowTexts()).toEqual(['needle alpha', 'needle beta', 'other']);
    expect(highlightedRows()).toEqual([1]);

    await clickButton('message.attachmentPreview.lineNumbers');
    expect(rowTexts()).toEqual(['101needle alpha', '102needle beta', '103other']);
    expect(highlightedRows()).toEqual([1]);

    state.scrollCalls = [];
    await clickButton('message.attachmentPreview.wrap');
    expect(state.scrollCalls).toEqual([{ index: 1, viewPosition: 0.3, animated: false }]);

    state.scrollCalls = [];
    const refreshedLines = ['changed', ...pagedLines.slice(1)];
    await renderPreview({
      text: refreshedLines.join('\n'),
      lines: refreshedLines,
      lineNumbers: pagedLineNumbers,
      initialLine: 2,
      find: makeFind(1),
    });
    expect(state.scrollCalls).toEqual([{ index: 1, viewPosition: 0.3, animated: false }]);
  });
});
