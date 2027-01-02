// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { RestoredQuestionsBar } from '../RestoredQuestionsBar';

const store = vi.hoisted(() => ({ followUp: vi.fn(async () => true) }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { followUpExpiredAskUser: store.followUp },
  mapServerMessages: (rows: { clientId: string; content: { requestId: string; questions: unknown[] } }[]) => rows.map((row) => ({
    clientId: row.clientId, role: 'ask_user', content: '', askUserRequestId: row.content.requestId,
    askUserQuestions: row.content.questions, askUserStatus: 'expired', askUserAnswers: {},
  })),
}));
const toasts = vi.hoisted(() => ({ info: vi.fn(), warning: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toasts }));

const row = (index: number) => ({
  clientId: `card-${index}`,
  sessionId: 's1',
  role: 'ask_user',
  createdAt: new Date(Date.UTC(2026, 11, 27, 13, index)).toISOString(),
  content: { requestId: `q${index}`, questions: [{ question: `Question ${index}?`, options: [{ label: `Answer ${index}` }] }] },
});
let cards = [0, 1, 2];
let unreadable = new Set<string>();
let changed: () => void = () => undefined;
const dismiss = vi.fn(async (_sessionId: string, batch: string) => batch === 'batch-1');
const original = window.electronAPI;
window.electronAPI = {
  ...original,
  agentIsland: {
    ...original?.agentIsland,
    listRestoredQuestionCards: vi.fn(async () => cards.length
      ? { batch: 'batch-1', cards: cards.map((index) => ({ clientId: `card-${index}`, requestId: `q${index}`, until: Date.now() + 60_000 })) }
      : null),
    dismissRestoredQuestions: dismiss,
    onRestoredAwaitingQuestionsChanged: vi.fn((cb: () => void) => { changed = cb; return () => undefined; }),
  },
  localDb: {
    ...original?.localDb,
    messages: { ...original?.localDb?.messages, aroundClientId: vi.fn(async (_sessionId: string, clientId: string) => {
      if (unreadable.has(clientId)) throw new Error('database busy');
      return [0, 1, 2].map(row).filter((item) => item.clientId === clientId);
    }) },
  },
} as unknown as typeof window.electronAPI;
afterAll(() => { window.electronAPI = original; });

beforeEach(async () => {
  cards = [0, 1, 2];
  unreadable = new Set();
  store.followUp.mockClear();
  dismiss.mockClear();
  setDataOwnerGeneration('owner-a', 1);
  await i18n.changeLanguage('en');
});
afterEach(cleanup);

const mount = (live = false) => render(<Tooltip.Provider><RestoredQuestionsBar sessionId="s1" liveQuestionActive={live} /></Tooltip.Provider>);
const pager = () => screen.getByTestId('restored-questions-pager').textContent;

describe('questions from before restart', () => {
  it('opens on the first card with a waiting dot and lets the user page through the rest', async () => {
    mount();
    await screen.findByText('Question 0?');
    expect(screen.getByTestId('restored-questions-dot')).toBeTruthy();
    expect(screen.getByText(i18n.t('chat.askUserQuestion.restoredTitle', { count: 3 }))).toBeTruthy();
    expect(pager()).toContain('1/3');
    fireEvent.click(screen.getByLabelText(i18n.t('chat.askUserQuestion.restoredNext')));
    expect(screen.getByText('Question 1?')).toBeTruthy();
    fireEvent.click(screen.getByLabelText(i18n.t('chat.askUserQuestion.restoredPrevious')));
    fireEvent.click(screen.getByLabelText(i18n.t('chat.askUserQuestion.restoredPrevious')));
    expect(screen.getByText('Question 2?')).toBeTruthy();
    expect(pager()).toContain('3/3');
  });

  it('shows the original card ready to answer, without a second cancel, an unanswered row or the long expiry note', async () => {
    mount();
    await screen.findByText('Question 0?');
    expect(screen.queryByTestId('ask-user-followup-toggle')).toBeNull();
    expect(screen.getByTestId('ask-user-followup-editor-0')).toBeTruthy();
    expect(screen.queryByText(i18n.t('chat.askUserQuestion.unanswered'))).toBeNull();
    expect(screen.queryByText(i18n.t('chat.askUserQuestion.cancelFollowUp'))).toBeNull();
    expect(screen.getByText(i18n.t('chat.askUserQuestion.restoredFollowUpDisclaimer'))).toBeTruthy();
    expect(screen.queryByText(i18n.t('chat.askUserQuestion.followUpDisclaimer'))).toBeNull();
  });

  it('stays collapsed while a live question is showing but can still be opened, and remembers a collapse', async () => {
    const view = mount(true);
    await screen.findByTestId('restored-questions-toggle');
    expect(screen.queryByText('Question 0?')).toBeNull();
    fireEvent.click(screen.getByTestId('restored-questions-toggle'));
    expect(await screen.findByText('Question 0?')).toBeTruthy();
    fireEvent.click(screen.getByTestId('restored-questions-toggle'));
    view.rerender(<Tooltip.Provider><RestoredQuestionsBar sessionId="s1" liveQuestionActive={false} /></Tooltip.Provider>);
    expect(screen.queryByText('Question 0?')).toBeNull();
  });

  it('checks the card again before sending, sends it as a history answer, then moves on to the next card', async () => {
    mount();
    await screen.findByText('Question 0?');
    fireEvent.click(screen.getByText('Answer 0'));
    cards = [1, 2];
    await act(async () => { fireEvent.click(screen.getByTestId('ask-user-followup-submit')); });
    expect(store.followUp).not.toHaveBeenCalled();
    cards = [0, 1, 2];
    await act(async () => changed());
    fireEvent.click(await screen.findByText('Answer 0'));
    await act(async () => { fireEvent.click(screen.getByTestId('ask-user-followup-submit')); });
    expect(store.followUp).toHaveBeenCalledWith('s1', expect.objectContaining({ requestId: 'q0', restored: true }));
    cards = [1, 2];
    await act(async () => changed());
    expect(await screen.findByText('Question 1?')).toBeTruthy();
    expect(pager()).toContain('1/2');
  });

  it('stops reminding for the whole batch without sending anything to the task', async () => {
    mount();
    await screen.findByText('Question 0?');
    expect(screen.getByTestId('restored-questions-close').textContent).toBe(i18n.t('chat.askUserQuestion.restoredDismiss'));
    cards = [];
    await act(async () => { fireEvent.click(screen.getByTestId('restored-questions-close')); });
    expect(dismiss).toHaveBeenCalledWith('s1', 'batch-1');
    expect(store.followUp).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('restored-questions-bar')).toBeNull());
  });

  it('reads the original card again from the database right before sending', async () => {
    mount();
    await screen.findByText('Question 0?');
    const list = vi.mocked(window.electronAPI.agentIsland.listRestoredQuestionCards!);
    list.mockClear();
    fireEvent.click(screen.getByText('Answer 0'));
    await act(async () => { fireEvent.click(screen.getByTestId('ask-user-followup-submit')); });
    expect(list).toHaveBeenCalledWith('s1', { verify: true });
  });

  it('keeps the bar and the chosen answer when the check before sending fails, and sends on retry', async () => {
    mount();
    await screen.findByText('Question 0?');
    const list = vi.mocked(window.electronAPI.agentIsland.listRestoredQuestionCards!);
    list.mockRejectedValueOnce(new Error('database busy'));
    toasts.info.mockClear();
    fireEvent.click(screen.getByText('Answer 0'));
    await act(async () => { fireEvent.click(screen.getByTestId('ask-user-followup-submit')); });
    expect(store.followUp).not.toHaveBeenCalled();
    expect(toasts.warning).toHaveBeenCalledWith(i18n.t('chat.askUserQuestion.restoredVerifyFailed'));
    expect(toasts.info).not.toHaveBeenCalledWith(i18n.t('chat.askUserQuestion.restoredStale'));
    expect(screen.getByTestId('restored-questions-bar')).toBeTruthy();
    expect(screen.getByText('Question 0?')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('ask-user-followup-submit')); });
    expect(store.followUp).toHaveBeenCalledWith('s1', expect.objectContaining({ requestId: 'q0' }));
  });

  it('keeps a card it could not read in the bar, says so and can retry', async () => {
    unreadable = new Set(['card-0']);
    mount();
    expect(await screen.findByText(i18n.t('chat.askUserQuestion.restoredLoadFailed'))).toBeTruthy();
    expect(pager()).toContain('1/3');
    unreadable = new Set();
    await act(async () => { fireEvent.click(screen.getByText(i18n.t('chat.askUserQuestion.restoredRetry'))); });
    expect(await screen.findByText('Question 0?')).toBeTruthy();
  });

  it('names the expand button for screen readers by what it opens', async () => {
    mount();
    await screen.findByText('Question 0?');
    expect(screen.getByTestId('restored-questions-toggle').getAttribute('aria-label')).toBe(i18n.t('chat.askUserQuestion.restoredCollapse'));
    fireEvent.click(screen.getByTestId('restored-questions-toggle'));
    expect(screen.getByTestId('restored-questions-toggle').getAttribute('aria-label')).toBe(i18n.t('chat.askUserQuestion.restoredExpand'));
  });
});
