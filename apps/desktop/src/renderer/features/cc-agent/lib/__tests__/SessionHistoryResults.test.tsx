// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import type { Message } from '@/lib/ccAgent.types';
import { listMessagesFor } from '@/lib/makerTransport';
import { expect, it, vi } from 'vitest';
import { SessionHistoryResults, SessionHistorySearch } from '../../SessionHistorySearch';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';

vi.mock('@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent', () => ({
  requestChatTaskFocus: vi.fn(),
}));
vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: vi.fn(), aroundMessagesFor: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: Message[]) => [...rows].reverse(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('opens the selected original message when two different speakers match the same keyword', () => {
  render(
    <SessionHistoryResults
      sessionId="session"
      hits={[
        {
          messageId: '21',
          messageClientId: 'u21',
          role: 'user',
          createdAt: '2026-12-01',
          preview: 'night needle',
        },
        {
          messageId: '48',
          messageClientId: 'a48',
          role: 'assistant',
          createdAt: '2026-12-02',
          preview: 'morning needle',
        },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /night needle/ }));
  fireEvent.click(screen.getByRole('button', { name: /morning needle/ }));
  expect(vi.mocked(requestChatTaskFocus).mock.calls).toEqual([
    ['session', 'u21', 'history-search'],
    ['session', 'a48', 'history-search'],
  ]);
});

it('excludes forked parent history and can focus a reply exactly at the side-chat boundary', async () => {
  const rows = [21, 20].map((ms): Message => ({
    id: String(ms),
    clientId: 'client-' + ms,
    sessionId: 'side',
    role: 'assistant',
    content: ms === 21 ? 'needle at boundary' : 'needle from parent',
    createdAt: new Date(ms).toISOString(),
    toolUseId: null,
    agentMeta: null,
  }));
  vi.mocked(listMessagesFor).mockResolvedValueOnce(rows);
  const view = render(<SessionHistorySearch sessionId="side" fromMsInclusive={21} />);
  fireEvent(
    view.container.querySelector('[data-session-history-search]')!,
    new Event('open-session-history-search'),
  );
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'needle' } });
  const result = await view.findByRole('button', { name: /needle at boundary/ });
  expect(view.queryByText('needle from parent')).toBeNull();
  fireEvent.click(result);
  expect(requestChatTaskFocus).toHaveBeenLastCalledWith('side', 'client-21', 'history-search');
});
