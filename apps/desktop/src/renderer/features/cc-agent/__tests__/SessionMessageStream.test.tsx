// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { HistoryViewController } from '@cindy/maker-shared/message-window';
import type { ChatMessage, HistoryChatMessage } from '@/lib/makerChatStore';
import { SessionMessageStream } from '../SessionMessageStream';

const history = vi.hoisted(() => ({ view: null as HistoryViewController<HistoryChatMessage> | null }));
vi.mock('@/lib/makerChatStore', () => ({
  getRemoteHistoryView: () => history.view,
}));
vi.mock('@/components/branding/BrandLoadingMark', () => ({
  BrandLoadingMark: () => <span>Loading</span>,
}));
vi.mock('@/components/chat/MessageStream', () => ({
  RENDER_WINDOW_INITIAL_ITEMS: 80,
  MessageStream: ({ sessionId }: { sessionId: string }) => <div>{sessionId}</div>,
}));

it('displays previously committed worker history on remount and defers a new snapshot', async () => {
  let content = 'initial';
  const controller = new HistoryViewController<HistoryChatMessage>({
    refreshOnResume: false,
    page: async () => ({ version: 1, hasMore: false, nextCursor: null, items: [{
      type: 'messages', key: 'page', messages: [{ id: 'id', clientId: 'id', role: 'assistant',
        content, createdAt: '2026-01-01T00:00:00Z' }],
    }] }),
    details: async () => ({ version: 1, hasMore: false, nextCursor: null, messages: [] }),
    expanded: async () => undefined,
  });
  history.view = controller;
  controller.setActive(true);
  await controller.refresh();
  const messages: ChatMessage[] = [];
  const view = (sessionId: string) => render(
    <SessionMessageStream sessionId={sessionId} messages={messages} workingDir="" workerPane historyLoaded hasMoreMessages />,
  );
  const first = view('a');
  expect(first.queryByText('Loading')).not.toBeNull();
  await first.findByText('a');
  first.unmount();
  const previous = controller.getSnapshot();
  controller.setActive(false);
  controller.setActive(true);
  expect(controller.getSnapshot()).not.toBe(previous);
  const warm = view('a');
  expect(warm.queryByText('a')).not.toBeNull();
  warm.unmount();
  const other = view('b');
  expect(other.queryByText('Loading')).not.toBeNull();
  other.unmount();
  content = 'changed';
  await controller.refresh();
  const changed = view('a');
  expect(changed.queryByText('Loading')).not.toBeNull();
  changed.unmount();
});
