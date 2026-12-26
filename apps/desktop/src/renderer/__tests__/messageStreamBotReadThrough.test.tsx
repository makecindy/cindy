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
let focused = true;

const stream = (props: Partial<ComponentProps<typeof MessageStream>> = {}) => (
  <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
    <MessageStream sessionId="topic-1" workingDir="/tmp" messages={messages} historyLoaded isSessionStreaming={false}
      isPlanTurnWorking={false} onBotReadThrough={onRead} {...props} />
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
