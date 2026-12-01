// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/lib/makerChatStore';
import { SessionMessageStream } from '../SessionMessageStream';

const history = vi.hoisted(() => ({ snapshot: { ready: true } }));
vi.mock('@/lib/makerChatStore', () => ({
  getRemoteHistoryView: () => ({ getSnapshot: () => history.snapshot }),
}));
vi.mock('@/components/branding/BrandLoadingMark', () => ({
  BrandLoadingMark: () => <span>Loading</span>,
}));
vi.mock('@/components/chat/MessageStream', () => ({
  RENDER_WINDOW_INITIAL_ITEMS: 80,
  MessageStream: ({ sessionId }: { sessionId: string }) => <div>{sessionId}</div>,
}));

it('displays previously committed worker history on remount and defers a new snapshot', async () => {
  const messages: ChatMessage[] = [];
  const view = (sessionId: string) => render(
    <SessionMessageStream sessionId={sessionId} messages={messages} workingDir="" workerPane historyLoaded hasMoreMessages />,
  );
  const first = view('a');
  expect(first.queryByText('Loading')).not.toBeNull();
  await first.findByText('a');
  first.unmount();
  const warm = view('a');
  expect(warm.queryByText('a')).not.toBeNull();
  warm.unmount();
  const other = view('b');
  expect(other.queryByText('Loading')).not.toBeNull();
  other.unmount();
  history.snapshot = { ready: true };
  const changed = view('a');
  expect(changed.queryByText('Loading')).not.toBeNull();
  changed.unmount();
});
