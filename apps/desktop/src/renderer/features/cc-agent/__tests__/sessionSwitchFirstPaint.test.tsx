// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/lib/makerChatStore';
import { SessionMessageStream } from '../CCAgentSessionView';

const mounted = vi.hoisted(() => vi.fn());

vi.mock('@/components/chat/MessageStream', () => ({
  RENDER_WINDOW_INITIAL_ITEMS: 80,
  MessageStream({ messages }: { messages: ChatMessage[] }) {
    mounted(messages.at(-1)?.content);
    return <span>{messages.at(-1)?.content}</span>;
  },
}));

function stream(count: number, options: {
  switchView?: 'task' | 'collaboration';
  historyLoaded?: boolean;
  hasMoreMessages?: boolean;
  id?: string;
  text?: string;
} = {}) {
  const { id = 'a', text = id, ...props } = options;
  const messages = Array.from({ length: count }, (_, i) => ({
    role: 'assistant', content: text, clientId: id + i,
  })) as ChatMessage[];
  return <SessionMessageStream key={id} messages={messages} workingDir="" historyLoaded {...props} />;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mounted.mockClear();
});
const frame = () => act(() => { vi.advanceTimersToNextFrame(); });

it.each([
  [79, false, false],
  [79, true, true],
  [80, false, true],
  [239, false, true],
  [240, false, true],
] as const)('loaded task with %i messages and more=%s defers=%s', (count, more, defer) => {
  render(stream(count, { switchView: 'task', hasMoreMessages: more }));
  expect(mounted).toHaveBeenCalledTimes(defer ? 0 : 1);
  frame();
  frame();
  expect(mounted).toHaveBeenCalledTimes(1);
});

it('keeps cold and non-task views on their original paths', () => {
  const view = render(stream(239, { hasMoreMessages: true }));
  view.rerender(stream(240, { id: 'b' }));
  view.rerender(stream(240, { id: 'c', switchView: 'collaboration', historyLoaded: false }));
  view.rerender(stream(1, { id: 'd', switchView: 'task', historyLoaded: false, hasMoreMessages: true }));
  expect(mounted.mock.calls.flat()).toEqual(['a', 'c']);
  frame();
  frame();
  expect(mounted.mock.calls.flat()).toEqual(['a', 'c', 'd']);
});

it('renders the latest target snapshot after two updates, never an intermediate session', () => {
  const view = render(stream(1));
  view.rerender(stream(80, { id: 'b', switchView: 'task' }));
  frame();
  view.rerender(stream(1, { id: 'c', switchView: 'collaboration' }));
  view.rerender(stream(1, { id: 'c', switchView: 'collaboration', text: 'delta' }));
  frame();
  view.rerender(stream(1, { id: 'c', switchView: 'collaboration', text: 'latest' }));
  expect(mounted.mock.calls.flat()).toEqual(['a']);
  frame();
  expect(mounted.mock.calls.flat()).toEqual(['a', 'latest']);
});

it('cancels unmounted streams when switching away and immediately back', () => {
  const view = render(stream(2));
  view.rerender(stream(80, { id: 'b', switchView: 'task' }));
  view.rerender(stream(2));
  view.rerender(stream(80, { id: 'c', switchView: 'task' }));
  frame();
  view.unmount();
  frame();
  expect(mounted.mock.calls.flat()).toEqual(['a', 'a']);
});
