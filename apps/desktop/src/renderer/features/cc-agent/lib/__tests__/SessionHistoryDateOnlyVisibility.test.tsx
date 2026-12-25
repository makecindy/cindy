// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Message } from '@/lib/ccAgent.types';
import { listMessagesFor } from '@/lib/makerTransport';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionHistorySearch } from '../../SessionHistorySearch';

vi.mock('@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent', () => ({ requestChatTaskFocus: vi.fn() }));
vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: vi.fn(), aroundMessagesFor: vi.fn(async () => []) }));
vi.mock('@/lib/makerChatStore', async () => {
  const actual = await vi.importActual<typeof import('@/lib/makerChatStore')>('@/lib/makerChatStore');
  return { mapServerMessages: actual.mapServerMessages };
});
vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  };
});

function message(
  n: number,
  role: Message['role'],
  content: Message['content'],
  minute: number,
  agentMeta: Message['agentMeta'] = null,
): Message {
  return {
    id: String(n),
    clientId: `client-${n}`,
    sessionId: 's',
    role,
    content,
    createdAt: new Date(2026, 2, 10, 12, minute).toISOString(),
    toolUseId: null,
    agentMeta,
  };
}

const rows: Message[] = [
  message(4, 'assistant', 'answer of the day', 5),
  message(3, 'user', '[UI_ACTION_TRIGGER]Background command bg_1 completed.', 4),
  message(2, 'user', 'auto resume trigger', 3, { autoResume: true } as Message['agentMeta']),
  message(1, 'user', 'question of the day', 2),
];

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
const resultButtons = () => screen.getAllByRole('button').filter((button) => button.querySelector('time'));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(listMessagesFor).mockReset();
  vi.mocked(listMessagesFor).mockResolvedValue(rows);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('does not list hidden synthetic trigger rows as blank hits in a date-only search', async () => {
  const view = render(<SessionHistorySearch sessionId="s" />);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  fireEvent.change(screen.getByLabelText('ccAgent.search.dateFrom'), { target: { value: '2026-03-10' } });
  fireEvent.change(screen.getByLabelText('ccAgent.search.dateTo'), { target: { value: '2026-03-10' } });
  await settle();
  expect(resultButtons().map((button) => button.textContent)).toEqual([
    expect.stringContaining('answer of the day'),
    expect.stringContaining('question of the day'),
  ]);
});

it('does not list blank assistant rows or assistant system cards as hits in a date-only search', async () => {
  vi.mocked(listMessagesFor).mockResolvedValue([
    message(7, 'assistant', '   ', 8),
    message(6, 'assistant', '', 7, {
      modelChange: { fromModel: 'old-model', toModel: 'new-model', modelOnly: true },
    }),
    message(5, 'assistant', '', 6, {
      contextRebuild: { reason: 'context-overflow', handoff: 'compacted summary' },
    }),
    message(4, 'assistant', 'answer of the day', 5),
    message(1, 'user', 'question of the day', 2),
  ]);
  const view = render(<SessionHistorySearch sessionId="s" />);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  fireEvent.change(screen.getByLabelText('ccAgent.search.dateFrom'), { target: { value: '2026-03-10' } });
  fireEvent.change(screen.getByLabelText('ccAgent.search.dateTo'), { target: { value: '2026-03-10' } });
  await settle();
  expect(resultButtons().map((button) => button.textContent)).toEqual([
    expect.stringContaining('answer of the day'),
    expect.stringContaining('question of the day'),
  ]);
});
