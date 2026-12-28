// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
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
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const prose = '核'.repeat(600);
const report: ChatMessage = { clientId: 'report', role: 'assistant', content: '结果'.repeat(301), turnCompleted: true };
const call = (id: string): ChatMessage => ({
  clientId: id, role: 'tool_use', toolUseId: id, toolName: 'Bash', toolInput: { command: 'pwd' }, content: '',
});
const result = (id: string): ChatMessage => ({
  clientId: id + '-result', role: 'tool_result', toolUseId: id, content: 'ok',
});
function progress(extra?: Partial<ChatMessage>): ChatMessage[] {
  return [
    { clientId: 'user', role: 'user', content: 'Review' },
    { clientId: 'start', role: 'assistant', content: 'Checking' },
    call('first'), result('first'),
    { clientId: 'progress', role: 'assistant', content: prose, ...extra },
    call('second'),
  ];
}

function stream(messages: ChatMessage[], props: Partial<React.ComponentProps<typeof MessageStream>> = {}) {
  return <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
    <MessageStream sessionId="prose" agentKind="pi" workingDir="/synthetic" messages={messages}
      historyLoaded isSessionStreaming={false} isPlanTurnWorking={false} {...props} />
  </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>;
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-client-id="${id}"]`)!;
const toggle = () => row('progress').querySelector<HTMLButtonElement>('button[data-scroll-disclosure-header]')!;

describe('standalone assistant progress in the message stream', () => {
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

  it('keeps a manual fold across completion and session changes, with original order and final copy', async () => {
    const running = progress();
    const view = render(stream(running, { isSessionStreaming: true }));
    expect(row('progress').textContent).toContain(prose);
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle());
    await waitFor(() => expect(row('progress').textContent).not.toContain(prose));
    const complete = [...running, result('second'), report];
    view.rerender(stream(complete));
    await waitFor(() => expect(row('report').textContent).toContain(report.content));
    expect(row('report').querySelector('button[data-scroll-disclosure-header]')).toBeNull();
    expect(row('report').querySelector('button[aria-label="chat.messageActionBar.copy"]')).toBeTruthy();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    view.unmount();
    const other = render(stream(complete, { sessionId: 'other' }));
    expect(row('progress').textContent).toContain(prose);
    other.unmount();
    render(stream(complete.map(message => ({ ...message }))));
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle());
    expect(row('progress').textContent).toContain(prose);
    expect(row('progress').compareDocumentPosition(row('report')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const copy = 'button[aria-label="chat.messageActionBar.copy"]';
    expect(row('progress').querySelector(copy)).toBeNull();
    await act(async () => { fireEvent.click(row('report').querySelector(copy)!); });
    expect(writeText).toHaveBeenCalledWith(report.content);
  });

  it.each([
    { content: '核'.repeat(601), assistantPhase: 'commentary' },
    { content: '- Alpha\n- Bravo\n- Charlie' },
  ])('reveals folded text on a message jump and protects a short wrap-up ($assistantPhase)', async extra => {
    const messages = [...progress(extra), result('second'), { ...report, content: 'Sent' }];
    const view = render(stream(messages));
    expect(row('progress').textContent).toContain(extra.content.slice(-6));
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle());
    await waitFor(() => expect(row('progress').textContent).not.toContain(extra.content.slice(-6)));
    expect(row('report').textContent).toContain('Sent');
    view.rerender(stream(messages, { focusMessageClientId: 'progress', focusMessageRequestId: 1 }));
    expect(row('progress').textContent).toContain(extra.content.slice(-6));
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  it.each([
    { content: '', systemCardType: 'auto-resume' as const },
    { content: CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT },
  ])('keeps the fold through continuation and completed history ($systemCardType)', async continuation => {
    const running = [...progress({ content: '核'.repeat(601) }), result('second')];
    const view = render(stream(running, { isSessionStreaming: true }));
    fireEvent.click(toggle());
    const resumed: ChatMessage[] = [
      ...running, { clientId: 'resume', role: 'user', ...continuation }, call('third'),
    ];
    await act(async () => { view.rerender(stream(resumed, { isSessionStreaming: true })); });
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(row('progress').textContent).not.toContain(prose);
    const complete = [...resumed, result('third'), report];
    view.rerender(stream(complete));
    await waitFor(() => expect(row('report').textContent).toContain(report.content));
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    view.unmount();
    await act(async () => { render(stream(complete)); });
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { fireEvent.click(toggle()); });
    expect(row('progress').textContent).toContain('核'.repeat(601));
  });

  it('allows folding while the next question is queued and restores the only result once sent', async () => {
    const messages = progress();
    const queued: ChatMessage = { clientId: 'queued', role: 'user', content: 'Next question' };
    const view = render(stream(messages, {
      isSessionStreaming: true, pendingMessages: [queued], renderPendingMessage: message => <span>{message.content}</span>,
    }));
    await waitFor(() => expect(row('queued').textContent).toContain(queued.content));
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle());
    expect(row('progress').textContent).not.toContain(prose);
    await act(async () => {
      view.rerender(stream([...messages, result('second'), queued, call('third')], { isSessionStreaming: true }));
    });
    expect(toggle()).toBeNull();
    expect(row('progress').textContent).toContain(prose);
  });

  it.each([
    { clientId: 'queued' },
    { clientId: 'unsent', unsentInputReceivedAt: 1000 },
  ])('keeps prose folded when a $clientId input appears during work', async input => {
    const messages = progress();
    const view = render(stream(messages, { isSessionStreaming: true }));
    fireEvent.click(toggle());
    await act(async () => {
      view.rerender(stream(messages, {
        isSessionStreaming: true, pendingMessages: [{ ...input, role: 'user', content: 'Next question' }],
        renderPendingMessage: message => <span>{message.content}</span>,
      }));
    });
    await waitFor(() => expect(row(input.clientId).textContent).toContain('Next question'));
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(row('progress').textContent).not.toContain(prose);
    fireEvent.click(toggle());
    expect(row('progress').textContent).toContain(prose);
  });

  it('preserves selected prose when a tool starts and when a new question follows a stop', async () => {
    const running = progress({ content: '核'.repeat(601) });
    const view = render(stream(running.slice(0, -1), { isSessionStreaming: true }));
    const paragraph = row('progress').querySelector('p')!;
    const selection = window.getSelection()!;
    selection.selectAllChildren(paragraph);
    expect(selection.toString()).toBe('核'.repeat(601));
    await act(async () => { view.rerender(stream(running, { isSessionStreaming: true })); });
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(selection.toString()).toBe('核'.repeat(601));
    await act(async () => {
      view.rerender(stream([...running, result('second'),
        { clientId: 'next', role: 'user', content: 'Next question' }, call('third')], { isSessionStreaming: true }));
    });
    expect(toggle()).toBeNull();
    expect(row('progress').querySelector('p')).toBe(paragraph);
    expect(selection.toString()).toBe('核'.repeat(601));
  });

  it('includes folded prose in image sharing without changing the reading state', async () => {
    render(stream([...progress(), result('second'), report]));
    fireEvent.click(toggle());
    expect(row('progress').textContent).not.toContain(prose);
    await act(async () => { shareSelectionStore.enter('prose', 'progress'); });
    expect(row('progress').textContent).toContain(prose);
    await act(async () => { shareSelectionStore.exit(); });
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps inline image deliveries outside the text disclosure', async () => {
    const image = '![chart](cindy-media://blobs/' + 'a'.repeat(64) + '.png)';
    const view = render(stream([...progress(), result('second'), report]));
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      view.rerender(stream([...progress({ content: image }), result('second'), report]));
    });
    expect(toggle()).toBeNull();
  });

  it('shows the only result again if work stops, and never folds a sealed or explicit answer', async () => {
    const running = progress();
    const view = render(stream(running, { isSessionStreaming: true }));
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle());
    view.rerender(stream([...running, result('second')]));
    expect(toggle()).toBeNull();
    expect(row('progress').textContent).toContain(prose);
    for (const marker of [{ turnCompleted: true }, { assistantPhase: 'final_answer' }, { explicitDelivery: true }]) {
      await act(async () => { view.rerender(stream([...progress(marker), result('second'), report])); });
      expect(toggle()).toBeNull();
      expect(row('progress').textContent).toContain(prose);
    }
  });
});
