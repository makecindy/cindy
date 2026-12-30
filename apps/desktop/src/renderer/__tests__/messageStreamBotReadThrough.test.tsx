// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/hooks/useAgentCapabilities', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: null, loading: false, error: null, stale: false, refresh: () => undefined }),
}));
vi.mock('@/components/chat/AssistantMessage', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/chat/AssistantMessage')>(),
  AssistantMessage: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/components/chat/UserAgentMessage', () => ({
  UserAgentMessage: ({ content }: { content: string }) => <div>{content}</div>,
}));

import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatMessage } from '@/lib/makerChatStore';

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const messages: ChatMessage[] = [
  { clientId: 'ask', role: 'user', content: 'Question', createdAt: at(1) },
  { clientId: 'reply', role: 'assistant', content: 'Answer', turnCompleted: true, createdAt: at(2) },
];
const onRead = vi.fn<(position: number) => void>();
const reportRead = (position: number) => onRead(position);
let focused = true;

const stream = (props: Partial<ComponentProps<typeof MessageStream>> = {}) => (
  <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
    <MessageStream sessionId="topic-1" workingDir="/tmp" messages={messages} historyLoaded isSessionStreaming={false}
      isPlanTurnWorking={false} onBotReadThrough={reportRead} {...props} />
  </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>
);
const nextFrame = () => act(async () => { vi.advanceTimersByTime(50); });

beforeEach(() => {
  focused = true;
  onRead.mockClear();
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(window, { electronAPI: { onSelectionContextMenuAddToChat: () => () => undefined, onWindowFocusChange: () => () => undefined } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('companion reply list read position', () => {
  it('waits for the window to regain focus', async () => {
    focused = false;
    render(stream());
    await nextFrame();
    expect(onRead).not.toHaveBeenCalled();
    focused = true;
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(2)));
  });

  it('waits until history has loaded and the reply has finished', async () => {
    const view = render(stream({ historyLoaded: false }));
    await nextFrame();
    view.rerender(stream({ isSessionStreaming: true }));
    await nextFrame();
    expect(onRead).not.toHaveBeenCalled();
    view.rerender(stream());
    await nextFrame();
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(2)));
  });

  it('ignores a new reply while the reader is scrolled up', async () => {
    const view = render(stream());
    await nextFrame();
    onRead.mockClear();
    const scroller = view.container.querySelector<HTMLElement>('[data-message-stream-scroll], [class*="overflow-y-auto"]')!;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 4_000 },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: { configurable: true, writable: true, value: 1_000 },
    });
    fireEvent.wheel(scroller, { deltaY: -200 });
    view.rerender(stream({ messages: [...messages,
      { clientId: 'late', role: 'assistant', content: 'Later', turnCompleted: true, createdAt: at(9) }] }));
    await nextFrame();
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onRead).not.toHaveBeenCalled();
  });
});

describe('position of the last reply the home computer has saved', () => {
  const saved: ChatMessage[] = [{ ...messages[0]!, id: 'row-ask' }, { ...messages[1]!, id: 'row-reply' },
    { clientId: 'ask-again', id: 'row-ask-again', role: 'user', content: 'Again', createdAt: at(8) }];
  const half: ChatMessage = { clientId: 'late', role: 'assistant', content: 'Half of', createdAt: at(9) };
  const onSaved = vi.fn<(position: number, savedPosition: number, finishedPosition: number, shown?: ChatMessage) => void>();
  const show = (last: ChatMessage, streaming = false) =>
    stream({ messages: [...saved, last], isSessionStreaming: streaming, simplifiedBotConversation: true, onBotReadThrough: onSaved });
  beforeEach(() => { onSaved.mockClear(); });

  it('stays at the earlier reply when a half-received one is closed on this computer only', async () => {
    const view = render(show({ ...half, isStreaming: true }, true));
    await nextFrame();
    expect(onSaved).not.toHaveBeenCalled();
    view.rerender(show({ ...half, isStreaming: false }));
    await nextFrame();
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onSaved).toHaveBeenLastCalledWith(Date.parse(at(9)), Date.parse(at(2)), Date.parse(at(2)), expect.objectContaining({ createdAt: at(2) }));
    expect(onSaved.mock.calls.every(([, savedPosition]) => savedPosition === Date.parse(at(2)))).toBe(true);
  });

  it('moves on by itself once the whole reply arrives from history, using the time of the home computer', async () => {
    const view = render(show({ ...half, isStreaming: false }));
    await nextFrame();
    view.rerender(show({ ...half, id: 'row-late', content: 'Half of the whole reply', turnCompleted: true, isStreaming: false, createdAt: at(12) }));
    await nextFrame();
    expect(onSaved).toHaveBeenLastCalledWith(Date.parse(at(12)), Date.parse(at(12)), Date.parse(at(12)), expect.objectContaining({ content: 'Half of the whole reply' }));
  });

  it('tells a saved reply apart from one the home computer has marked as finished', async () => {
    const view = render(show({ ...half, isStreaming: false }));
    await nextFrame();
    view.rerender(show({ ...half, id: 'row-late', isStreaming: false }));
    await nextFrame();
    expect(onSaved).toHaveBeenLastCalledWith(Date.parse(at(9)), Date.parse(at(9)), Date.parse(at(2)), expect.objectContaining({ content: 'Half of' }));
    view.rerender(show({ ...half, id: 'row-late', turnCompleted: false, isStreaming: false }));
    await nextFrame();
    expect(onSaved).toHaveBeenLastCalledWith(Date.parse(at(9)), Date.parse(at(9)), Date.parse(at(2)), expect.objectContaining({ content: 'Half of' }));
  });

  it('reports a reply that finishes normally as soon as it is done', async () => {
    const view = render(show({ ...half, isStreaming: true }, true));
    await nextFrame();
    expect(onSaved).not.toHaveBeenCalled();
    view.rerender(show({ ...half, id: 'row-late', content: 'The whole reply', turnCompleted: true, isStreaming: false }));
    await nextFrame();
    expect(onSaved).toHaveBeenLastCalledWith(Date.parse(at(9)), Date.parse(at(9)), Date.parse(at(9)), expect.objectContaining({ content: 'The whole reply' }));
  });

  it.each([['late'], ['history-live:late']])('does not take the placeholder id %s for a saved reply', async (id) => {
    render(show({ ...half, id, isStreaming: false }));
    await nextFrame();
    expect(onSaved).toHaveBeenLastCalledWith(Date.parse(at(9)), Date.parse(at(2)), Date.parse(at(2)), expect.objectContaining({ createdAt: at(2) }));
  });
});

describe('companion reply that arrives while the topic is collapsed', () => {
  const viewportHeight = 600;
  const nativeScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
  let panelWidth = 440;
  let rowsSettled = true;
  let replyHeight = 40;
  let earlierHeight = 40;
  let observers: Set<() => void>;
  const rowHeight = (row: Element) => {
    if (panelWidth === 0) return 3_000;
    if (!rowsSettled) return 700;
    const key = row.getAttribute('data-render-item-key');
    if (key?.includes('late')) return replyHeight;
    return key?.includes('reply') ? earlierHeight : 40;
  };
  const rows = (root: ParentNode) => [...root.querySelectorAll('[data-render-item-key]')];
  const contentHeight = (root: ParentNode) => rows(root).reduce((sum, row) => sum + rowHeight(row), 0);
  const isScroller = (node: Element) => node.hasAttribute('data-scroll-container');
  const asked: ChatMessage[] = [...messages, { clientId: 'ask-again', role: 'user', content: 'Again', createdAt: at(8) }];
  const answered: ChatMessage[] = [...asked,
    { clientId: 'late', role: 'assistant', content: 'Late reply', turnCompleted: true, createdAt: at(9) }];
  const resize = async () => {
    act(() => { observers.forEach(notify => notify()); });
    await nextFrame();
  };

  beforeEach(() => {
    panelWidth = 440;
    rowsSettled = true;
    replyHeight = 40;
    earlierHeight = 40;
    observers = new Set();
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    vi.stubGlobal('ResizeObserver', class {
      private readonly notify: () => void;
      constructor(callback: ResizeObserverCallback) { this.notify = () => callback([], this as unknown as ResizeObserver); }
      observe() { observers.add(this.notify); }
      unobserve() {}
      disconnect() { observers.delete(this.notify); }
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => panelWidth);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return isScroller(this) ? viewportHeight : contentHeight(this);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Math.max(isScroller(this) ? viewportHeight : 0, contentHeight(this));
    });
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, top: number) {
      nativeScrollTop.set!.call(this, isScroller(this) ? Math.max(0, Math.min(top, this.scrollHeight - viewportHeight)) : top);
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = this.closest('[data-scroll-container]');
      if (!scroller || isScroller(this)) return new DOMRect(0, 0, panelWidth, viewportHeight);
      const all = rows(scroller);
      const row = this.closest('[data-render-item-key]') ?? this;
      const index = all.indexOf(row);
      const top = all.slice(0, Math.max(0, index)).reduce((sum, row) => sum + rowHeight(row), 0);
      return new DOMRect(0, top - scroller.scrollTop, panelWidth, index < 0 ? contentHeight(this) : rowHeight(row));
    });
  });

  const scrollerOf = (view: ReturnType<typeof render>) => view.container.querySelector<HTMLElement>('[data-scroll-container]')!;
  const lowest = (scroller: HTMLElement) => scroller.scrollHeight - viewportHeight;
  const browserScroll = async (scroller: HTMLElement, top: number) => {
    nativeScrollTop.set!.call(scroller, Math.max(0, Math.min(top, lowest(scroller))));
    fireEvent.scroll(scroller);
    await nextFrame();
  };
  const orders = ['width callback', 'scroll event before rows settle'] as const;
  type First = typeof orders[number];
  const collapse = async (view: ReturnType<typeof render>, props: Parameters<typeof stream>[0]) => {
    panelWidth = 0;
    view.rerender(stream({ ...props, onBotReadThrough: undefined }));
    await resize();
    onRead.mockClear();
  };
  const reopen = async (view: ReturnType<typeof render>, props: Parameters<typeof stream>[0], first: First, widthCallback = true) => {
    const scroller = scrollerOf(view);
    panelWidth = 440;
    if (first === 'scroll event before rows settle') {
      rowsSettled = false;
      await browserScroll(scroller, scroller.scrollTop);
      rowsSettled = true;
      await browserScroll(scroller, scroller.scrollTop);
    }
    view.rerender(stream(props));
    await nextFrame();
    if (widthCallback) await resize();
    return scroller;
  };
  const receiveWhileCollapsed = async (props: Parameters<typeof stream>[0]) => {
    const view = render(stream({ ...props, messages: asked }));
    await resize();
    await collapse(view, { ...props, messages: asked });
    view.rerender(stream({ ...props, messages: answered, onBotReadThrough: undefined }));
    await resize();
    return view;
  };
  const reopenAfterReply = async (sessionId: string, first: First, widthCallback = true) =>
    reopen(await receiveWhileCollapsed({ sessionId }), { sessionId, messages: answered }, first, widthCallback);

  it.each(orders)('is read once the topic is open again and the whole reply is on screen, %s first', async (first) => {
    await reopenAfterReply(`short-reply-${first}`, first);
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });

  it('is read once the reader scrolls down even if no width callback ever comes', async () => {
    const scroller = await reopenAfterReply('no-width-callback', 'scroll event before rows settle', false);
    fireEvent.wheel(scroller, { deltaY: 200 });
    await browserScroll(scroller, lowest(scroller));
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });

  it.each(orders)('stays unread in a background window until the window is focused, %s first', async (first) => {
    focused = false;
    await reopenAfterReply(`background-window-${first}`, first);
    expect(onRead).not.toHaveBeenCalled();
    focused = true;
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });

  it.each(orders)('stays unread while the end of a long reply is below the screen, %s first', async (first) => {
    replyHeight = 2_000;
    const scroller = await reopenAfterReply(`long-reply-${first}`, first);
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onRead).not.toHaveBeenCalled();
    fireEvent.wheel(scroller, { deltaY: 200 });
    await browserScroll(scroller, lowest(scroller));
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });

  it.each([
    ['short', 40, true, 1_520],
    ['long', 2_000, false, 2_024],
  ])('comes back to a %s reply after leaving the page while collapsed', async (label, height, read, top) => {
    replyHeight = height;
    earlierHeight = 2_000;
    const sessionId = `left-${label}`;
    const view = await receiveWhileCollapsed({ sessionId });
    view.unmount();
    panelWidth = 440;
    const scroller = scrollerOf(render(stream({ sessionId, messages: answered })));
    await resize();
    act(() => { window.dispatchEvent(new Event('focus')); });
    if (read) expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
    else expect(onRead).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(top);
  });

  it.each(orders.flatMap(first => [[40, first], [2_000, first]] as const))(
    'lets the reader scroll up after a reply %i high was measured again, %s first', async (height, first) => {
      replyHeight = height;
      earlierHeight = 2_000;
      const scroller = await reopenAfterReply(`scroll-up-${height}-${first}`, first);
      onRead.mockClear();
      await browserScroll(scroller, 900);
      await resize();
      act(() => { window.dispatchEvent(new Event('focus')); });
      expect(scroller.scrollTop).toBe(900);
      expect(onRead).not.toHaveBeenCalled();
    });

  it('lets the reader drag the scrollbar up before the reply is measured again', async () => {
    earlierHeight = 2_000;
    const props = { sessionId: 'drag-first', messages: answered };
    const view = await receiveWhileCollapsed(props);
    const scroller = scrollerOf(view);
    panelWidth = 440;
    fireEvent.mouseDown(scroller, { clientX: panelWidth + 5 });
    await browserScroll(scroller, 900);
    fireEvent.mouseUp(window);
    view.rerender(stream(props));
    await resize();
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(scroller.scrollTop).toBe(900);
    expect(onRead).not.toHaveBeenCalled();
  });

  describe.each([
    ['pages up', 1_700, (scroller: HTMLElement) => fireEvent.keyDown(scroller, { key: 'PageUp' })],
    ['scrolls half a page down', 2_500, (scroller: HTMLElement) => fireEvent.wheel(scroller, { deltaY: 300 })],
    ['swipes half a page down', 2_500, (scroller: HTMLElement) => fireEvent.touchMove(scroller, { touches: [{ clientY: 100 }] })],
  ])('reader who %s before the reply is measured again', (label, top, input) => {
    const scrollBeforeMeasure = async (sessionId: string) => {
      earlierHeight = 2_000;
      replyHeight = 2_000;
      const props = { sessionId, messages: answered, ownsHardwareScrollActions: false };
      const view = await receiveWhileCollapsed(props);
      const scroller = await reopen(view, props, 'scroll event before rows settle', false);
      expect(scroller.scrollTop).toBe(2_200);
      input(scroller);
      await browserScroll(scroller, top);
      expect(scroller.scrollTop).toBe(top);
      return { view, props, scroller, place: readingPlace(scroller) };
    };
    const readingPlace = (scroller: HTMLElement) => {
      const row = rows(scroller).find(item => item.getBoundingClientRect().bottom > 0)!;
      return [row.getAttribute('data-render-item-key'), row.getBoundingClientRect().top];
    };
    const expectStillReading = (scroller: HTMLElement, place: ReturnType<typeof readingPlace>) => {
      act(() => { window.dispatchEvent(new Event('focus')); });
      expect(readingPlace(scroller)).toEqual(place);
      expect(onRead).not.toHaveBeenCalled();
    };

    it('is not pulled away by the late width callback', async () => {
      const { scroller, place } = await scrollBeforeMeasure(`${label}-late-callback`);
      await resize();
      expectStillReading(scroller, place);
    });

    it('comes back to the same place after leaving the page before the width callback', async () => {
      const { view, props, place } = await scrollBeforeMeasure(`${label}-left`);
      view.unmount();
      const scroller = scrollerOf(render(stream(props)));
      await resize();
      expectStillReading(scroller, place);
    });
  });

  describe.each([
    ['the main chat of a companion', { simplifiedBotConversation: true }],
    ['an ordinary session', { onBotReadThrough: undefined }],
  ])('%s that is collapsed and opened again', (label, props) => {
    it.each([
      ['at the latest reply', undefined, asked, 1_480, orders[0]],
      ['at the latest reply', undefined, asked, 1_480, orders[1]],
      ['at the latest reply, with a new one', undefined, answered, 1_520, orders[0]],
      ['at the latest reply, with a new one', undefined, answered, 1_520, orders[1]],
      ['in the middle', 900, asked, 900, orders[0]],
      ['in the middle, with a new reply', 900, answered, 900, orders[0]],
    ] as const)('keeps the place of a reader %s', async (place, top, messages, expected, first) => {
      earlierHeight = 2_000;
      const session = { ...props, sessionId: `${label}-${place}-${first}` };
      const view = render(stream({ ...session, messages: asked }));
      await resize();
      if (top !== undefined) {
        fireEvent.wheel(scrollerOf(view), { deltaY: top - 1_480 });
        await browserScroll(scrollerOf(view), top);
      }
      await collapse(view, { ...session, messages: asked });
      view.rerender(stream({ ...session, messages, onBotReadThrough: undefined }));
      await resize();
      expect((await reopen(view, { ...session, messages }, first)).scrollTop).toBe(expected);
    });
  });
});
