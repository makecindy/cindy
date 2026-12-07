// @vitest-environment jsdom

import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 工作台在右侧栏里有自己的数据订阅，这里只验证伙伴对话的挂载与读位。
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mocks = vi.hoisted(() => {
  const defaultCloud: CompanionCloudSnapshot = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] };
  return {
    navigate: vi.fn(),
    read: undefined as undefined | ((at: number) => void),
    params: { botId: 'bot-1', sessionId: 'session-1' } as Record<string, string | undefined>,
    demoted: [] as string[],
    cloudCache: defaultCloud,
    cached: [] as unknown[],
    unread: {} as Record<string, number>,
    locationState: null as unknown,
    redirectTo: [] as string[],
    receivedMentions: [] as unknown[],
  };
});
vi.mock('../botStore', () => ({
  useBotProfiles: () => mocks.cached,
  getBotProfiles: () => mocks.cached,
  // A loaded roster stays usable while refreshes are queued; the gate must not wait on them.
  ensureBotProfilesLoaded: () => new Promise(() => {}),
  hasLoadedBotProfiles: () => true,
  getBotUnreadCounts: () => mocks.unread,
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => {
    if (mocks.cloudCache.demotedBotIds !== mocks.demoted) {
      mocks.cloudCache = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: mocks.demoted };
    }
    return mocks.cloudCache;
  },
}));
vi.mock('../CompanionShadowBanner', () => ({ CompanionShadowBanner: ({ botId }: { botId: string }) => <div data-testid="shadow-banner">{botId}</div> }));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => mocks.params,
  useLocation: () => ({ search: '', state: mocks.locationState }),
  Navigate: ({ to }: { to: string }) => { mocks.redirectTo.push(to); return <div data-testid="original-task" />; },
}));
// The private-chat topic host belongs to the chat surface these tests isolate.
vi.mock('../BotDmThreadHost', () => ({ BotDmThreadHost: ({ children }: { children: import('react').ReactNode }) => <>{children}</> }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ botUnreadBoundaryAt, onBotReadThrough, readOnly, botIdentity, botMentions }: { botUnreadBoundaryAt?: number | null; onBotReadThrough?: (at: number) => void; readOnly?: boolean; botIdentity?: { canonicalChat?: boolean; name: string }; botMentions?: unknown }) => {
    mocks.read = onBotReadThrough;
    mocks.receivedMentions.push(botMentions);
    return <div data-testid="chat" data-bot-name={botIdentity?.name} data-unread-boundary={botUnreadBoundaryAt ?? ''} data-readonly={readOnly ? 'yes' : 'no'} data-canonical-chat={String(botIdentity?.canonicalChat)} />;
  },
}));

import { BotSessionView } from '../BotSessionView';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getBotLastReadAt,
  markBotRead,
  resetBotReadStateForTests,
  setBotReadStateOwner,
} from '../botReadState';

let messageListeners: Array<(payload: unknown) => void> = [];

function installElectronApi(bot: unknown): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: {
      localDb: {
        bots: {
          get: vi.fn(async () => bot),
          list: vi.fn(async () => [bot]),
        },
        messages: {
          onCreated: (cb: (payload: unknown) => void) => {
            messageListeners.push(cb);
            return () => {
              messageListeners = messageListeners.filter((entry) => entry !== cb);
            };
          },
        },
      },
    },
  });
}

const readyBot = {
  id: 'bot-1',
  name: 'PR steward',
  status: 'active',
  enabled: true,
  sessions: [{ id: 'session-1', kind: 'chat', role: 'canonical', status: 'active' }],
};

beforeEach(() => {
  mocks.read = undefined;
  messageListeners = [];
  window.localStorage.clear();
  resetBotReadStateForTests();
  // The application AuthContext commits this fence before selecting its read namespace.
  setDataOwnerGeneration('owner-1', 1);
  setBotReadStateOwner('owner-1');
  mocks.params = { botId: 'bot-1', sessionId: 'session-1' };
  mocks.demoted = [];
  mocks.cached = [];
  mocks.unread = {};
  mocks.locationState = null;
  mocks.redirectTo = [];
  mocks.receivedMentions = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(10_000);
  installElectronApi(readyBot);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetBotReadStateForTests();
});

describe('Bot conversation read position', () => {
  // Reopening must render the existing local chat before delayed metadata returns.
  // Existing tests only observed the final resolved gate. Unit: a cached binding + pending IPC.
  it('shows the cached chat read-only during validation and removes it on a revoked binding', async () => {
    mocks.cached = [readyBot];
    let resolve!: (value: unknown) => void;
    vi.mocked(window.electronAPI.localDb.bots.get).mockImplementation(() => new Promise(r => { resolve = r; }) as any);
    const view = render(<BotSessionView />);
    expect(view.getByTestId('chat').dataset.readonly).toBe('yes');
    expect(mocks.read).toBeUndefined();
    await act(async () => resolve({ ...readyBot, status: 'deleted' }));
    expect(view.queryByTestId('chat')).toBeNull();
  });

  it('waits for a rendered reply rather than marking a mounted chat read to wall-clock time', async () => {
    const view = render(<BotSessionView />);
    await waitFor(() => expect(view.getByTestId('chat')).toBeTruthy());
    // Private-chat actions (add to group) belong to the canonical chat only.
    expect(view.getByTestId('chat').dataset.canonicalChat).toBe('true');
    expect(getBotLastReadAt('bot-1')).toBeNull();
    act(() => mocks.read?.(3_000));
    expect(getBotLastReadAt('bot-1')).toBe(3_000);
    act(() => mocks.read?.(2_000));
    expect(getBotLastReadAt('bot-1')).toBe(3_000);
  });
  it('preserves the entry boundary and ignores message arrival without a viewport receipt', async () => {
    markBotRead('bot-1', 5_000);
    // The roster's unread count (the sidebar badge source) decides the boundary; opening
    // the chat no longer re-reads the whole roster for this one number.
    mocks.unread = { 'bot-1': 2 };
    const view = render(<BotSessionView />);
    await waitFor(() => expect(view.getByTestId('chat').dataset.unreadBoundary).toBe('5000'));
    expect(window.electronAPI.localDb.bots.list).not.toHaveBeenCalled();
    act(() => messageListeners.forEach(listener => listener({ sessionId: 'session-1' })));
    expect(getBotLastReadAt('bot-1')).toBe(5_000);
    act(() => mocks.read?.(7_000));
    expect(getBotLastReadAt('bot-1')).toBe(7_000);
    expect(view.getByTestId('chat').dataset.unreadBoundary).toBe('5000');
  });
  it('opening an older Bot task cannot acknowledge the canonical chat', async () => {
    markBotRead('bot-1', 5_000);
    installElectronApi({ ...readyBot, sessions: [{ id: 'session-1', kind: 'chat', role: 'history', status: 'active' }] });
    const view = render(<BotSessionView />);
    await waitFor(() => expect(view.getByTestId('original-task')).toBeTruthy());
    // Without the sidebar's direct-entry state the old URL still opens that exact task.
    expect(mocks.redirectTo.at(-1)).toContain('session-1');
    expect(view.queryByTestId('chat')).toBeNull();
    expect(mocks.read).toBeUndefined();
    expect(getBotLastReadAt('bot-1')).toBe(5_000);
  });

  // The sidebar now skips /bots/:botId when the roster shows a healthy main chat
  // (cindy-bots-runtime §3.1: a lost or deleted main chat must still reach repair).
  // Unit: a direct-entry route whose fresh read no longer has that main chat.
  it.each([
    ['the main chat was deleted', { ...readyBot, sessions: [] }],
    ['the main chat was replaced', { ...readyBot, sessions: [{ id: 'session-2', kind: 'chat', role: 'canonical', status: 'active' }] }],
  ])('hands a sidebar direct entry back to the Bot page when %s', async (_case, freshBot) => {
    mocks.locationState = { botDirectEntry: true };
    installElectronApi(freshBot);
    const view = render(<BotSessionView />);
    await waitFor(() => expect(view.getByTestId('original-task')).toBeTruthy());
    expect(mocks.redirectTo.at(-1)).toBe('/bots/bot-1');
  });

  it('does not mark anything read when the Bot task cannot be opened', async () => {
    installElectronApi({ ...readyBot, status: 'archived' });

    render(<BotSessionView />);

    await waitFor(() => expect(messageListeners.length).toBe(0));
    expect(getBotLastReadAt('bot-1')).toBeNull();
  });

  // localDb.bots.get 返回未变更的伙伴元数据时，BotSessionView 应复用 mentions 数组引用，
  // 避免首帧后对 CCAgentSessionView / MessageStream 造成无意义重渲染。
  it('reuses mentions reference when bots.get confirms unchanged metadata', async () => {
    const secondBot = { ...readyBot, id: 'bot-2', name: 'Review mate', sessions: [] };
    mocks.cached = [readyBot, secondBot];
    let resolve!: (value: unknown) => void;
    vi.mocked(window.electronAPI.localDb.bots.get).mockImplementation(() => new Promise(r => { resolve = r; }) as any);
    render(<BotSessionView />);
    const initialMentions = mocks.receivedMentions.at(-1);
    expect(initialMentions).toEqual([{ id: 'bot-2', name: 'Review mate', description: undefined }]);
    await act(async () => resolve({ ...readyBot }));
    expect(mocks.receivedMentions.at(-1)).toBe(initialMentions);
  });
});

describe('a demoted copy', () => {
  // #16039: A and B have different canonical session ids. Cloud home/rename can
  // arrive before the local demotion marker or the next local roster refresh.
  it.each(['macbook', 'mini'])('uses the published home on %s before local demotion', async (selfDeviceId) => {
    mocks.cloudCache = { enabled: true, selfDeviceId, humanActorId: 'user', demotedBotIds: mocks.demoted,
      actors: [{ id: 'actor', externalId: readyBot.id, homeDeviceId: 'mini', name: 'Updated on Mini', avatar: null }] };
    const id = selfDeviceId === 'mini' ? 'new-main-chat' : 'session-1';
    mocks.params.sessionId = id;
    installElectronApi({ ...readyBot, sessions: [{ ...readyBot.sessions[0], id }] });
    const view = render(<BotSessionView />);
    const chat = await view.findByTestId('chat');
    expect(chat.dataset.readonly).toBe(selfDeviceId === 'mini' ? 'no' : 'yes');
    expect(!!view.queryByTestId('shadow-banner')).toBe(selfDeviceId !== 'mini');
    expect(chat.dataset.botName).toBe(selfDeviceId === 'mini' ? readyBot.name : 'Updated on Mini');
  });

  it('shows the main-computer banner and keeps the main task read only', async () => {
    mocks.demoted = ['bot-1'];
    const view = render(<BotSessionView />);
    await waitFor(() => expect(view.getByTestId('chat')).toBeTruthy());
    expect(view.getByTestId('shadow-banner').textContent).toBe('bot-1');
    expect(view.getByTestId('chat').getAttribute('data-readonly')).toBe('yes');
    expect(view.getByTestId('chat').dataset.canonicalChat).toBe('false');
  });

  it('keeps an ordinary companion writable', async () => {
    const view = render(<BotSessionView />);
    await waitFor(() => expect(view.getByTestId('chat')).toBeTruthy());
    expect(view.queryByTestId('shadow-banner')).toBeNull();
    expect(view.getByTestId('chat').getAttribute('data-readonly')).toBe('no');
    expect(view.getByTestId('chat').dataset.canonicalChat).toBe('true');
  });
});
