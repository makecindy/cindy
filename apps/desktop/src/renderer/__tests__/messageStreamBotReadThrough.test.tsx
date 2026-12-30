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
  let panelWidth = 440;
  let replyHeight = 40;
  let observers: Set<() => void>;
  const rowHeight = (row: Element) => (panelWidth === 0 ? 3_000 : row.textContent?.includes('Late') ? replyHeight : 40);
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
    replyHeight = 40;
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
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = this.closest('[data-scroll-container]');
      if (!scroller || isScroller(this)) return new DOMRect(0, 0, panelWidth, viewportHeight);
      const all = rows(scroller);
      const index = all.indexOf(this);
      const top = all.slice(0, Math.max(0, index)).reduce((sum, row) => sum + rowHeight(row), 0);
      return new DOMRect(0, top - scroller.scrollTop, panelWidth, index < 0 ? contentHeight(this) : rowHeight(this));
    });
  });

  const reopenAfterReply = async (sessionId: string) => {
    const view = render(stream({ sessionId, messages: asked }));
    await resize();
    panelWidth = 0;
    view.rerender(stream({ sessionId, messages: asked, onBotReadThrough: undefined }));
    await resize();
    onRead.mockClear();
    view.rerender(stream({ sessionId, messages: answered, onBotReadThrough: undefined }));
    await resize();
    panelWidth = 440;
    view.rerender(stream({ sessionId, messages: answered }));
    await nextFrame();
    await resize();
    return view.container.querySelector<HTMLElement>('[data-scroll-container]')!;
  };

  it('is read once the topic is open again and the whole reply is on screen', async () => {
    await reopenAfterReply('short-reply');
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });

  it('stays unread in a background window until the window is focused', async () => {
    focused = false;
    await reopenAfterReply('background-window');
    expect(onRead).not.toHaveBeenCalled();
    focused = true;
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });

  it('stays unread while the end of a long reply is below the screen', async () => {
    replyHeight = 2_000;
    const scroller = await reopenAfterReply('long-reply');
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(onRead).not.toHaveBeenCalled();
    scroller.scrollTop = scroller.scrollHeight - viewportHeight;
    fireEvent.wheel(scroller, { deltaY: 200 });
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(onRead).toHaveBeenLastCalledWith(Date.parse(at(9)));
  });
});
