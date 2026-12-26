// @vitest-environment jsdom
import { createElement, forwardRef, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TextDocumentPreview,
  type TextDocumentFindController,
  type TextDocumentPage,
} from '@/session/TextDocumentPreview';

const state = vi.hoisted(() => ({
  list: null as { data?: readonly string[] } | null,
  clipboard: vi.fn<(text: string) => Promise<void>>(),
}));

vi.mock('@legendapp/list/react-native', () => ({
  LegendList: forwardRef((props: { data: readonly string[]; renderItem: (info: { item: string; index: number }) => ReactNode }, _ref) => {
    state.list = props;
    return createElement('div', null, props.data.map((item, index) => props.renderItem({ item, index })));
  }),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID, style, accessibilityLiveRegion }: { children?: ReactNode; testID?: string; style?: { backgroundColor?: string }; accessibilityLiveRegion?: 'polite' | 'assertive' | 'none' }) =>
    createElement('div', { 'data-testid': testID, 'data-bg': style?.backgroundColor, 'aria-live': accessibilityLiveRegion === 'none' ? 'off' : accessibilityLiveRegion }, children);
  return {
    View,
    Text: View,
    TextInput: ({ value, onChangeText }: { value?: string; onChangeText?: (value: string) => void }) =>
      createElement('input', {
        value,
        onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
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
  PreviewIconButton: ({ label, onPress }: { label?: string; onPress?: () => void }) =>
    createElement('button', { 'aria-label': label, onClick: onPress }),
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
  state.clipboard.mockReset();
  state.clipboard.mockResolvedValue(undefined);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); });

async function renderPreview(props: {
  text: string;
  lines?: readonly string[];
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


  it('shows a readable search failure instead of a zero-match count, without hiding the document', async () => {
    const find: TextDocumentFindController = {
      open: true,
      query: 'needle',
      total: 0,
      current: 0,
      activeRow: null,
      failed: true,
      searching: false,
      onToggle: vi.fn(),
      onQueryChange: vi.fn(),
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      onClose: vi.fn(),
    };
    await renderPreview({ text: 'remaining page content', find });
    expect(host.textContent).not.toContain('0/0');
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe('files.presentation.preview.failure.readFailed');
    expect(host.textContent).toContain('remaining page content');
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('needle');
  });

  it('keeps normal find statuses and does not display a failure when the search is closed', async () => {
    const find: TextDocumentFindController = {
      open: true,
      query: 'needle',
      total: 0,
      current: 0,
      activeRow: null,
      onToggle: vi.fn(),
      onQueryChange: vi.fn(),
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      onClose: vi.fn(),
    };
    const render = (state: Partial<TextDocumentFindController>) =>
      renderPreview({ text: 'remaining page content', find: { ...find, ...state } });

    await render({ searching: true });
    expect(host.textContent).toContain('…');
    expect(host.textContent).not.toContain('files.presentation.preview.failure.readFailed');
    await render({ searching: false });
    expect(host.textContent).toContain('0/0');
    expect(host.textContent).not.toContain('files.presentation.preview.failure.readFailed');
    await render({ total: 3, current: 2, truncated: true });
    expect(host.textContent).toContain('2/3+');
    await render({ open: false, failed: true });
    expect(host.textContent).not.toContain('files.presentation.preview.failure.readFailed');
    expect(host.querySelector('input')).toBeNull();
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
