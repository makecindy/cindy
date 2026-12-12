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
import { MessageListItemViewableContext } from '@/session/messageListVisibility';
import { SelectionMenuText } from '@/session/SelectionMenuText';

const bridge = vi.hoisted(() => ({
  attach: vi.fn(async () => {}),
  detach: vi.fn(async () => {}),
  listeners: new Set<(event: { registration: string; action: string; text: string }) => void>(),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, findNodeHandle: () => 42 }));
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
  Text: ({ onLayout, children }: { onLayout: (event: unknown) => void; children: string }) =>
    createElement('span', { onClick: () => onLayout({ nativeEvent: { target: 42 } }) }, children),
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
