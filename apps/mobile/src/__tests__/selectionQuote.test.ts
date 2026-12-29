// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commitSelectionMenuAction,
  handleSelectionQuoteMenuAction,
  SelectionQuoteContext,
  sliceRenderedSelection,
} from '@/session/selectionQuote';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';
import { LegendListRowContext } from '@/session/listRowState';
import {
  MessageListItemViewableContext, MessageListVisibility, MessageListVisibilityContext, useMessageListItemVisible,
} from '@/session/messageListVisibility';
import { MarkdownViewportRowContext, useMarkdownViewportRow } from '@/session/useMarkdownBlockViewport';
import { SelectionMenuText } from '@/session/SelectionMenuText';

const bridge = vi.hoisted(() => ({
  attach: vi.fn(async (_tag: number, _registration: string) => {}),
  detach: vi.fn(async (_registration: string) => {}),
  listeners: new Set<(event: { registration: string; action: string; text: string }) => void>(),
}));
const platform = vi.hoisted(() => ({ OS: 'android' }));
const list = vi.hoisted(() => ({
  report: (_row: { key: string; size: number; sizeVisible: number; scrollSize: number }) => {},
}));
vi.mock('@legendapp/list/react-native', () => ({
  useViewabilityAmount: (callback: typeof list.report) => { list.report = callback; },
}));
vi.mock('react-native', () => ({
  Platform: platform,
  findNodeHandle: (node: HTMLElement) => Number(node.dataset.tag ?? (node.textContent === 'last' ? 43 : 42)),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({
    attach: bridge.attach,
    detach: bridge.detach,
    addListener: (_: string, handler: (event: { registration: string; action: string; text: string }) => void) => {
      bridge.listeners.add(handler);
      return { remove: () => bridge.listeners.delete(handler) };
    },
  }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ ref, onLayout, onFocusCapture, selectable, children }: {
    onFocusCapture?: () => void;
    ref: React.Ref<HTMLSpanElement>; onLayout: (event: unknown) => void; selectable?: boolean; children: React.ReactNode;
  }) => createElement('span', {
    ref, onFocusCapture, tabIndex: 0, 'data-selectable': String(selectable), onClick: () => onLayout({ nativeEvent: { target: 42 } }),
  }, children),
}));

describe('sliceRenderedSelection', () => {
  const lines = ['first line\n', 'second line\n', 'third'];

  it('slices within a single line', () => {
    expect(sliceRenderedSelection(lines, 0, 5)).toBe('first');
  });

  it('slices across line boundaries (lines join to the full rendered string)', () => {
    expect(sliceRenderedSelection(lines, 6, 17)).toBe('line\nsecond');
  });

  it('clamps out-of-range offsets from stale layouts', () => {
    expect(sliceRenderedSelection(lines, 23, 999)).toBe('third');
  });

  it('returns null for collapsed, inverted, or whitespace-only selections', () => {
    expect(sliceRenderedSelection(lines, 5, 5)).toBeNull();
    expect(sliceRenderedSelection(lines, 7, 3)).toBeNull();
    expect(sliceRenderedSelection(lines, 10, 11)).toBeNull();
    expect(sliceRenderedSelection([], 0, 5)).toBeNull();
  });
});

describe('handleSelectionQuoteMenuAction', () => {
  const lines = ['abc\n', 'defg'];

  it('commits the sliced selection text', () => {
    const commitQuote = vi.fn();
    handleSelectionQuoteMenuAction(
      { nativeEvent: { target: 1, start: 0, end: 3 } },
      lines,
      { commitQuote },
    );
    expect(commitQuote).toHaveBeenCalledWith('abc');
  });

  it('ignores events when layout lines are missing or the slice is empty', () => {
    const commitQuote = vi.fn();
    handleSelectionQuoteMenuAction(
      { nativeEvent: { target: 1, start: 0, end: 3 } },
      [],
      { commitQuote },
    );
    handleSelectionQuoteMenuAction(
      { nativeEvent: { target: 1, start: 3, end: 4 } },
      lines,
      { commitQuote },
    );
    expect(commitQuote).not.toHaveBeenCalled();
  });

  it('opens a side chat with only the selected rendered text and preserves the main draft', () => {
    const mainDraft = ['keep this draft'];
    const sideDraft: string[] = [];
    handleSelectionQuoteMenuAction(
      { nativeEvent: { target: 1, start: 1, end: 9 } },
      ['前😀选区\n', '第二段结束'],
      { commitQuote: text => mainDraft.push(text), askInSideChat: text => sideDraft.push(text) },
      'side-chat',
    );
    expect(sideDraft).toEqual(['😀选区\n第二段']);
    expect(mainDraft).toEqual(['keep this draft']);
  });

  it('ignores unavailable side-chat, unknown actions, and empty selections', () => {
    const commitQuote = vi.fn();
    const askInSideChat = vi.fn();
    commitSelectionMenuAction('side-chat', 'selection', { commitQuote });
    commitSelectionMenuAction('unknown', 'selection', { commitQuote, askInSideChat });
    commitSelectionMenuAction('side-chat', '\n ', { commitQuote, askInSideChat });
    expect(commitQuote).not.toHaveBeenCalled();
    expect(askInSideChat).not.toHaveBeenCalled();
  });
});

describe('SelectionMenuText', () => {
  const roots: ReturnType<typeof createRoot>[] = [];
  afterEach(() => {
    act(() => roots.splice(0).forEach(root => root.unmount()));
    vi.useRealTimers();
    platform.OS = 'android';
    document.body.replaceChildren();
    bridge.attach.mockClear();
    bridge.detach.mockClear();
  });
  function mount(ctx: React.ContextType<typeof SelectionQuoteContext>, selectable = true) {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(createElement(SelectionQuoteContext.Provider, { value: ctx },
      createElement(SelectionMenuText, { selectable }, 'rendered message'))));
    act(() => container.querySelector('span')!.click());
    return root;
  }

  it('routes only the current native registration and releases it when the task closes', () => {
    const mainDraft: string[] = [];
    const sideDraft: string[] = [];
    const root = mount({ commitQuote: text => mainDraft.push(text), askInSideChat: text => sideDraft.push(text) });
    const registration = (bridge.attach.mock.calls[0] as unknown as [number, string])[1];
    const emit = (id: string) => bridge.listeners.forEach(listener => listener({ registration: id, action: 'side-chat', text: 'selected words' }));
    emit('stale');
    expect(sideDraft).toEqual([]);
    emit(registration);
    expect(sideDraft).toEqual(['selected words']);
    expect(mainDraft).toEqual([]);
    act(() => root.render(null));
    emit(registration);
    expect(sideDraft).toEqual(['selected words']);
    expect(bridge.detach).toHaveBeenCalledWith(registration);
    expect(bridge.listeners.size).toBe(0);
  });

  it('leaves the native system menu alone in a read-only host', () => {
    mount(null);
    expect(bridge.attach).not.toHaveBeenCalled();
  });

  it.each(['streaming', 'read-only'] as const)(
    'enables quote and side-chat after %s ends without another layout',
    (initialState) => {
      const commitQuote = vi.fn();
      const askInSideChat = vi.fn();
      const ctx = { commitQuote, askInSideChat };
      const root = mount(initialState === 'read-only' ? null : ctx, initialState !== 'streaming');
      expect(bridge.attach).not.toHaveBeenCalled();

      act(() => root.render(createElement(SelectionQuoteContext.Provider, { value: ctx },
        createElement(SelectionMenuText, { selectable: true }, 'rendered message'))));

      expect(bridge.attach).toHaveBeenCalledExactlyOnceWith(
        42, expect.any(String), expect.any(String), expect.any(String),
      );
      const registration = (bridge.attach.mock.calls[0] as unknown as [number, string])[1];
      for (const action of ['quote', 'side-chat']) {
        bridge.listeners.forEach(listener => listener({ registration, action, text: 'selected words' }));
      }
      expect(commitQuote).toHaveBeenCalledExactlyOnceWith('selected words');
      expect(askInSideChat).toHaveBeenCalledExactlyOnceWith('selected words');
    },
  );

  it('keeps an open menu usable when a same-task render replaces the side-chat callback', () => {
    const commitQuote = vi.fn();
    const oldDraft: string[] = [];
    const newDraft: string[] = [];
    const root = mount({ commitQuote, askInSideChat: text => oldDraft.push(text) });
    const registration = (bridge.attach.mock.calls[0] as unknown as [number, string])[1];
    act(() => root.render(createElement(SelectionQuoteContext.Provider, {
      value: { commitQuote, askInSideChat: text => newDraft.push(text) },
    }, createElement(SelectionMenuText, { selectable: true }, 'rendered message'))));
    bridge.listeners.forEach(listener => listener({ registration, action: 'side-chat', text: 'selected words' }));
    expect(oldDraft).toEqual([]);
    expect(newDraft).toEqual(['selected words']);
  });

  it('keeps selection actions on visible text below the row threshold across scroll, resize and reuse', () => {
    vi.useFakeTimers();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    roots.push(root);
    const visibility = new MessageListVisibility(() => ({ top: 0, bottom: 800 }));
    const commitQuote = vi.fn();
    function Row({ rowKey, selectable }: { rowKey: string; selectable: boolean }) {
      const viewable = useMessageListItemVisible(rowKey);
      const viewportRow = useMarkdownViewportRow(rowKey, 5);
      return createElement(MessageListItemViewableContext.Provider, { value: viewable },
        createElement(MarkdownViewportRowContext.Provider, { value: viewportRow },
          createElement(SelectionMenuText, { selectable }, 'first'),
          createElement(SelectionMenuText, { selectable }, 'last')));
    }
    const render = (rowKey: string, selectable = true, active = true) => act(() => root.render(
      createElement(MessageListVisibilityContext.Provider, { value: visibility },
        createElement(LegendListRowContext.Provider, { value: true },
          createElement(MessageHistoryActive.Provider, { value: active },
            createElement(SelectionQuoteContext.Provider, { value: { commitQuote } }, createElement(Row, { rowKey, selectable }))))),
    ));
    const report = (size: number, sizeVisible: number, key = 'reply') => act(() => {
      visibility.update([{ key, isViewable: sizeVisible * 100 >= size * 5 }]);
      list.report({ key, size, sizeVisible, scrollSize: 800 });
    });
    const quote = (registration: string) => bridge.listeners.forEach(listener =>
      listener({ registration, action: 'quote', text: 'words' }));
    const attached = () => bridge.attach.mock.calls.filter(([, id]) =>
      !bridge.detach.mock.calls.some(([detached]) => detached === id));
    render('reply', false);
    const [first, last] = container.querySelectorAll('span');
    let offset = 0;
    first.getBoundingClientRect = () => new DOMRect(0, 20 - offset, 300, 40);
    last.getBoundingClientRect = () => new DOMRect(0, 23940 - offset, 300, 40);
    act(() => { first.click(); last.click(); });
    expect(bridge.attach).not.toHaveBeenCalled();
    report(24000, 800);
    expect(bridge.attach).not.toHaveBeenCalled();
    render('reply');
    expect(bridge.attach.mock.calls.map(([tag]) => tag)).toEqual([42]);
    const registration = bridge.attach.mock.calls[0][1];
    quote(registration);
    quote(registration);
    expect(commitQuote.mock.calls).toEqual([['words'], ['words']]);
    offset = 23200;
    act(() => { visibility.viewportChanged(); vi.advanceTimersByTime(80); });
    expect(bridge.detach).toHaveBeenCalledWith(registration);
    expect(bridge.attach.mock.calls.map(([tag]) => tag)).toEqual([42, 43]);
    quote(registration);
    expect(commitQuote).toHaveBeenCalledTimes(2);
    render('reply', true, false);
    expect(bridge.listeners.size).toBe(0);
    render('reply');
    expect(bridge.attach.mock.calls.at(-1)?.[0]).toBe(43);
    expect(bridge.listeners.size).toBe(1);
    report(24000, 0);
    expect(bridge.listeners.size).toBe(0);
    offset = -600;
    report(4000, 200);
    expect(attached().map(([tag]) => tag)).toEqual([42, 43]);
    report(4000, 199);
    expect(bridge.listeners.size).toBe(1);
    expect(attached().map(([tag]) => tag)).toEqual([42]);
    quote(attached()[0][1]);
    expect(commitQuote).toHaveBeenCalledTimes(3);
    report(4000, 200);
    expect(attached().map(([tag]) => tag)).toEqual([42, 43]);
    report(24000, 800);
    render('other');
    report(24000, 800);
    expect(bridge.listeners.size).toBe(0);
  });

  function mountHistory(selectable: boolean | undefined, ctx: React.ContextType<typeof SelectionQuoteContext> = { commitQuote: vi.fn() }) {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const paragraphRender = vi.fn();
    const Paragraph = ({ index }: { index: number }) => { paragraphRender(); return `paragraph ${index}`; };
    const message = createElement(SelectionQuoteContext.Provider, { value: ctx },
      createElement(SelectionMenuText, { selectable },
        Array.from({ length: 200 }, (_, index) => createElement(Paragraph, { key: index, index }))));
    const show = (active: boolean) => act(() => root.render(
      createElement(MessageHistoryActive.Provider, { value: active }, message)));
    show(true);
    const text = container.querySelector('span')!;
    act(() => text.click());
    return { container, paragraphRender, show, text };
  }

  it.each(['writable', 'read-only'] as const)(
    'stops Android selection while a %s history is hidden and restores it on return',
    (host) => {
      const { container, paragraphRender, show, text } = mountHistory(true, host === 'read-only' ? null : { commitQuote: vi.fn() });
      expect(text.dataset.selectable).toBe('true');
      for (let visit = 0; visit < 3; visit += 1) {
        show(false);
        expect(text.dataset.selectable).toBe('false');
        expect(bridge.listeners.size).toBe(0);
        show(true);
        expect(text.dataset.selectable).toBe('true');
        expect(bridge.listeners.size).toBe(host === 'read-only' ? 0 : 1);
      }
      expect(container.querySelector('span')).toBe(text);
      expect(paragraphRender).toHaveBeenCalledTimes(200);
    },
  );

  it.each(['writable', 'read-only'] as const)(
    'retires the focused Android text before disabling selection in a %s history',
    (host) => {
      const commitQuote = vi.fn();
      const { container, show, text } = mountHistory(true, host === 'read-only' ? null : { commitQuote });
      act(() => text.focus());
      expect(container.querySelector('span')).toBe(text);
      show(false);
      expect(text.isConnected).toBe(false);
      expect(text.dataset.selectable).toBe('true');
      const replacement = container.querySelector('span')!;
      expect(replacement.dataset.selectable).toBe('false');
      expect(replacement.textContent).toBe(text.textContent);
      expect(bridge.listeners.size).toBe(0);
      show(true);
      expect(bridge.attach).toHaveBeenCalledTimes(host === 'read-only' ? 0 : 1);
      replacement.dataset.tag = '44';
      act(() => replacement.click());
      expect(replacement.dataset.selectable).toBe('true');
      if (host === 'read-only') {
        expect(bridge.attach).not.toHaveBeenCalled();
        return;
      }
      const previous = bridge.attach.mock.calls[0][1];
      expect(bridge.detach).toHaveBeenCalledWith(previous);
      const [tag, current] = bridge.attach.mock.calls.at(-1)!;
      expect(tag).toBe(44);
      for (const registration of [previous, current]) {
        bridge.listeners.forEach(listener => listener({ registration, action: 'quote', text: registration }));
      }
      expect(commitQuote).toHaveBeenCalledExactlyOnceWith(current);
    },
  );

  it('keeps streaming text unselectable when its history returns', () => {
    const { show, text } = mountHistory(false);
    show(false);
    show(true);
    expect(text.dataset.selectable).toBe('false');
  });

  it('leaves iOS text selectable while its history is hidden', () => {
    platform.OS = 'ios';
    const { show, text } = mountHistory(true);
    act(() => text.focus());
    show(false);
    expect(text.isConnected).toBe(true);
    expect(text.dataset.selectable).toBe('true');
  });

  it('shares one native listener across multiple blocks and detaches when hidden or offscreen', () => {
    const commitQuote = vi.fn();
    const ctx = { commitQuote };
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const renderBlocks = (historyActive: boolean, viewable: boolean) => act(() => root.render(
      createElement(MessageHistoryActive.Provider, { value: historyActive },
        createElement(MessageListItemViewableContext.Provider, { value: viewable },
          createElement(SelectionQuoteContext.Provider, { value: ctx },
            createElement('div', null,
              createElement(SelectionMenuText, { selectable: true }, 'first'),
              createElement(SelectionMenuText, { selectable: true }, 'second'),
            )))),
    ));
    renderBlocks(true, true);
    act(() => container.querySelectorAll('span').forEach(span => span.click()));
    expect(bridge.attach).toHaveBeenCalledTimes(2);
    expect(bridge.listeners.size).toBe(1);
    const [firstReg, secondReg] = bridge.attach.mock.calls.map(call => (call as unknown as [number, string])[1]);
    bridge.listeners.forEach(listener => listener({ registration: secondReg, action: 'quote', text: 'second text' }));
    expect(commitQuote).toHaveBeenCalledExactlyOnceWith('second text');

    renderBlocks(false, true);
    expect(bridge.detach).toHaveBeenCalledWith(firstReg);
    expect(bridge.detach).toHaveBeenCalledWith(secondReg);
    expect(bridge.listeners.size).toBe(0);

    renderBlocks(true, false);
    expect(bridge.attach).toHaveBeenCalledTimes(2);
    expect(bridge.listeners.size).toBe(0);

    renderBlocks(true, true);
    expect(bridge.attach).toHaveBeenCalledTimes(4);
    expect(bridge.listeners.size).toBe(1);
  });
});
