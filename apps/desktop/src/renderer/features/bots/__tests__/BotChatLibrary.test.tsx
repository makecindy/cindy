// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  refresh: vi.fn(),
  ensure: vi.fn(),
  sendMessage: vi.fn(),
  getSession: vi.fn(),
  updateSession: vi.fn(),
  listMessages: vi.fn(),
  review: vi.fn(),
  lesson: vi.fn(),
  auxiliaryGet: vi.fn(),
  discardUnused: vi.fn(),
  searchHistory: vi.fn(),
  book: null as import('../botChatNotebook').ChatBook | null,
  profile: null as unknown,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }));
vi.mock('@/lib/orcaSessionIdentity', () => ({ standardSessionRoute: (id: string) => '/cc-agent/' + id }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { sendMessage: h.sendMessage } }));
vi.mock('@/lib/messageService', () => ({ list: h.listMessages }));
vi.mock('@/lib/sessionService', () => ({ get: h.getSession, update: h.updateSession }));
vi.mock('../botStore', () => ({
  canonicalBotSession: ({ sessions }: { sessions: Array<{ role?: string; status?: string }> }) =>
    sessions.find(row => row.role === 'canonical' && row.status === 'active'),
  refreshBotProfiles: h.refresh,
}));
vi.mock('../botChatNotebook', async importOriginal => {
  const actual = await importOriginal<typeof import('../botChatNotebook')>();
  return {
    ...actual,
    updateBook: async (_key: string, mutate?: (book: import('../botChatNotebook').ChatBook) => import('../botChatNotebook').ChatBook) => {
      h.book ??= actual.emptyBook();
      if (mutate) h.book = mutate(h.book);
      return h.book;
    },
  };
});

const { BotChatLibrary } = await import('../BotChatLibrary');

const main = { id: 'main', title: 'Main', kind: 'chat', updatedAt: 3, status: 'active', role: 'canonical' };
const extra = { id: 'chat-1', title: 'Extra', kind: 'thread', updatedAt: 2, status: 'active', role: 'thread', independentChat: true };

beforeEach(() => {
  h.book = null;
  h.profile = { id: 'bot-1', name: 'Buddy', status: 'active', capabilities: { memory: true }, sessions: [main, extra] };
  h.ensure.mockResolvedValue({ ok: true, sessionId: 'new-chat', created: true });
  h.sendMessage.mockResolvedValue(true);
  h.getSession.mockResolvedValue({ id: 'new-chat', workingDir: '/w', model: 'm', effort: 'high', permissionMode: 'auto' });
  h.updateSession.mockResolvedValue({});
  h.listMessages.mockResolvedValue([]);
  h.auxiliaryGet.mockResolvedValue({ options: [] });
  h.discardUnused.mockResolvedValue(undefined);
  h.searchHistory.mockResolvedValue({ results: [] });
  setDataOwnerGeneration('owner-1', 1);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      bots: {
        get: async () => h.profile,
        projects: { list: async () => [] },
        dmThread: { ensure: h.ensure },
        memory: { review: h.review, lesson: h.lesson },
        searchHistory: h.searchHistory,
      },
      sessions: { discardUnused: h.discardUnused },
    },
    maker: { auxiliaryModelSettingsGet: h.auxiliaryGet },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openLibrary() {
  render(<BotChatLibrary botId="bot-1" sessionId="main" />);
  fireEvent.click(screen.getByRole('button', { name: 'bots.library.title' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'bots.library.new' }) as HTMLButtonElement).disabled).toBe(false));
}

describe('BotChatLibrary', () => {
  it('keeps new chat as a draft until the first real send and cancels without creating a session', async () => {
    await openLibrary();

    fireEvent.click(screen.getByRole('button', { name: 'bots.library.new' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.library.new' }), { target: { value: 'draft message' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cancel' }));
    expect(h.ensure).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'bots.library.new' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'bots.library.new' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.library.new' }), { target: { value: 'hello buddy' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.send' }));

    await waitFor(() => expect(h.ensure).toHaveBeenCalledTimes(1));
    expect(h.ensure).toHaveBeenCalledWith({
      botId: 'bot-1',
      rootSessionId: 'main',
      rootClientId: expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i),
      independent: true,
    });
    await waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.sendMessage).toHaveBeenCalledWith(
      'new-chat', 'hello buddy', 'm', 'high', 'auto', '/w', undefined, undefined,
      { firstMessageIdentity: { clientId: expect.any(String), createdAt: expect.any(String) } },
    );
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/bot-1/session/new-chat', { state: undefined }));
    expect(h.review).not.toHaveBeenCalled();
    expect(h.lesson).not.toHaveBeenCalled();
    expect(h.discardUnused).not.toHaveBeenCalled();
  });

  it('discards the newly created empty independent chat when the first send is rejected', async () => {
    h.sendMessage.mockResolvedValue(false);
    await openLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'bots.library.new' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.library.new' }), { target: { value: 'hello buddy' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.send' }));

    await waitFor(() => expect(h.discardUnused).toHaveBeenCalledWith('new-chat'));
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.review).not.toHaveBeenCalled();
    expect(h.lesson).not.toHaveBeenCalled();
  });

  it('archives and restores independent chats locally without calling a model', async () => {
    await openLibrary();
    expect(screen.getAllByRole('button', { name: 'bots.library.archive' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'bots.library.archive' }));
    await waitFor(() => expect(h.book?.chats['chat-1']).toMatchObject({ archived: true }));
    expect(h.book?.chats['chat-1']?.restoredAt).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'bots.library.restore', hidden: true }));
    await waitFor(() => expect(h.book?.chats['chat-1']).toMatchObject({ archived: false }));
    expect(typeof h.book?.chats['chat-1']?.restoredAt).toBe('number');
    expect(h.review).not.toHaveBeenCalled();
    expect(h.lesson).not.toHaveBeenCalled();
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it('previews review notes without calling the review model until the user asks', async () => {
    h.listMessages.mockResolvedValue([
      { id: 'm1', clientId: 'c1', sessionId: 'main', role: 'assistant', content: 'TODO: run tests', agentMeta: null },
    ]);
    await openLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'bots.library.reviewNew' }));
    expect(await screen.findByText('run tests')).toBeTruthy();
    expect(h.review).not.toHaveBeenCalled();
    expect(h.lesson).not.toHaveBeenCalled();
  });

  it('keeps idle archiving off by default and saves an explicit local schedule', async () => {
    await openLibrary();
    expect(h.book?.schedule).toBeUndefined();
    const checkbox = screen.getByRole('checkbox', { name: 'bots.library.idle', hidden: true }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    fireEvent.change(screen.getByRole('spinbutton', { name: 'bots.library.idle', hidden: true }), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('bots.library.time', { selector: 'input[name="time"]' }), { target: { value: '08:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.library.save', hidden: true }));
    await waitFor(() => expect(h.book?.schedule).toEqual({ days: 5, time: '08:30' }));
    expect(h.review).not.toHaveBeenCalled();
    expect(h.lesson).not.toHaveBeenCalled();
  });
});
