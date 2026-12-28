// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { __test_internals as memory } from '@/hooks/useExpandedBlockMemory';
import type { ChatMessage } from '@/lib/makerChatStore';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}`,
    i18n: { language: 'en' } }),
}));

const turn = (id: string, silenced = true): ChatMessage[] => [
  { clientId: `${id}-letter`, role: 'user', content: `Letter ${id}`, createdAt: '2026-12-01T09:00:00.000Z',
    automationOrigin: { kind: 'session', senderSessionId: 'worker' }, ...(silenced ? { turnSilenced: true } : {}) },
  { clientId: `${id}-reply`, role: 'assistant', content: `Filed ${id}`, turnCompleted: true, createdAt: '2026-12-01T09:01:00.000Z' },
];
const ask: ChatMessage[] = [
  { clientId: 'ask', role: 'user', content: 'Ready?', createdAt: '2026-12-01T08:00:00.000Z' },
  { clientId: 'answer', role: 'assistant', content: 'Yes', turnCompleted: true, createdAt: '2026-12-01T08:01:00.000Z' },
];

function stream(messages: ChatMessage[], props: Partial<React.ComponentProps<typeof MessageStream>> = {}) {
  return <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
    <MessageStream sessionId="silent" agentKind="pi" workingDir="/synthetic" messages={messages}
      historyLoaded isSessionStreaming={false} isPlanTurnWorking={false} simplifiedBotConversation foldsSilentTurns {...props} />
  </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>;
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-client-id="${id}"]`);
const bars = () => [...document.querySelectorAll<HTMLButtonElement>('[data-silent-turns] button[data-scroll-disclosure-header]')];

describe('silenced background turns in the companion main chat', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: vi.fn(), configurable: true });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('CSS', { escape: (value: string) => value, supports: () => false });
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => undefined,
      onWindowFocusChange: () => () => undefined,
    });
  });
  afterEach(() => {
    cleanup();
    shareSelectionStore.exit();
    memory.reset();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows one row for neighbouring turns and opens every original row in place', async () => {
    render(stream([...ask, ...turn('one'), ...turn('two')]));
    expect(bars().map(bar => bar.textContent)).toEqual([expect.stringContaining('chat.silentTurns.title:2')]);
    expect(bars()[0]!.textContent).toContain('Filed two');
    expect(row('answer')).toBeTruthy();
    expect(row('one-letter')).toBeNull();
    fireEvent.click(bars()[0]!);
    for (const id of ['one-letter', 'one-reply', 'two-letter', 'two-reply']) expect(row(id)).toBeTruthy();
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(bars()[0]!);
    await waitFor(() => expect(row('one-letter')).toBeNull());
  });

  it('stays open when older and newer turns join the row', () => {
    const view = render(stream([...ask, ...turn('two')]));
    fireEvent.click(bars()[0]!);
    view.rerender(stream([...ask, ...turn('one'), ...turn('two'), ...turn('three')]));
    expect(bars()).toHaveLength(1);
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('true');
    for (const id of ['one-reply', 'two-reply', 'three-reply']) expect(row(id)).toBeTruthy();
  });

  it('opens the row for a jump to a message inside it', () => {
    const messages = [...ask, ...turn('one'), ...turn('two')];
    const view = render(stream(messages));
    expect(row('one-reply')).toBeNull();
    view.rerender(stream(messages, { focusMessageClientId: 'one-reply', focusMessageRequestId: 1 }));
    expect(row('one-reply')).toBeTruthy();
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(bars()[0]!);
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('false');
  });

  it('folds a turn that finished on screen once its silence arrives', async () => {
    const view = render(stream([...ask, ...turn('one', false)]));
    expect(row('one-reply')).toBeTruthy();
    expect(bars()).toHaveLength(0);
    await act(async () => { view.rerender(stream([...ask, ...turn('one')])); });
    await waitFor(() => expect(row('one-reply')).toBeNull());
    expect(bars()).toHaveLength(1);
  });

  it('leaves a letter alone while it is being read and folds the turn once the letter is closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const view = render(stream([...ask, ...turn('one', false)]));
      const toggle = () => fireEvent.click(row('one-letter')!.querySelector('button[aria-expanded]')!);
      toggle();
      await act(async () => { view.rerender(stream([...ask, ...turn('one')])); });
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(bars()).toHaveLength(0);
      expect(row('one-letter')).toBeTruthy();
      toggle();
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(bars()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a topic or ordinary chat', { foldsSilentTurns: false }],
    ['a task view', { simplifiedBotConversation: false }],
  ])('shows every turn in %s', (_name, props) => {
    render(stream([...ask, ...turn('one')], props));
    expect(bars()).toHaveLength(0);
    expect(row('one-letter')).toBeTruthy();
  });

  it('shows every turn while messages are being picked for sharing', async () => {
    render(stream([...ask, ...turn('one')]));
    expect(bars()).toHaveLength(1);
    await act(async () => { shareSelectionStore.enter('silent'); });
    expect(bars()).toHaveLength(0);
    expect(row('one-reply')).toBeTruthy();
  });
});
