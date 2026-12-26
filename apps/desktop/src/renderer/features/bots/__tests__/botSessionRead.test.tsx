// @vitest-environment jsdom

import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

const mocks = vi.hoisted(() => {
  const defaultCloud: CompanionCloudSnapshot = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] };
  return {
    navigate: vi.fn(),
    confirm: vi.fn(),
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
vi.mock('../BotDmThreadHost', () => ({ BotDmThreadHost: ({ children }: { children: import('react').ReactNode }) => <>{children}</> }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ botUnreadBoundaryAt, onBotReadThrough, readOnly, botIdentity, botMentions }: { botUnreadBoundaryAt?: number | null; onBotReadThrough?: (at: number) => void; readOnly?: boolean; botIdentity?: { canonicalChat?: boolean; name: string }; botMentions?: unknown }) => {
    mocks.read = onBotReadThrough;
    mocks.receivedMentions.push(botMentions);
    return <div data-testid="chat" data-bot-name={botIdentity?.name} data-unread-boundary={botUnreadBoundaryAt ?? ''} data-readonly={readOnly ? 'yes' : 'no'} data-canonical-chat={String(botIdentity?.canonicalChat)} />;
  },
}));

import { BotSessionView } from '../BotSessionView';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  hydrateDesktopRemoteOutbox, registerDesktopRemoteOutboxHandlers, resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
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
  makerChatStore.purgeSession('session-1');
  resetDesktopRemoteOutboxForTest();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  vi.useRealTimers();
  resetBotReadStateForTests();
});

describe('Bot conversation read position', () => {
  it.each([
    ['writer', 'outbox'], ['writer', 'home'], ['legacy', 'outbox'], ['legacy', 'home'],
    ['other', 'outbox'], ['other', 'home'],
  ])('checks a %s receipt when %s loads first', async (kind, first) => {
    mocks.cloudCache = {
      enabled: true, selfDeviceId: 'here', humanActorId: 'human', demotedBotIds: mocks.demoted,
      actors: [{ id: 'actor', externalId: 'bot-1', name: 'Writer', avatar: null, homeDeviceId: 'here' }],
    };
    mocks.cached = [readyBot];
    const remove = vi.fn(async () => {});
    const list = vi.fn(async () => [{
      kind: 'message', id: 'saved', deviceId: 'old-mac', sessionId: 'session-1', clientId: 'receipt',
      ...(kind === 'legacy' ? {} : { companionId: kind === 'writer' ? 'bot-1' : 'bot-2' }),
      localSeq: 1, createdAt: 1, updatedAt: 1, deliveryMode: 'queue', state: 'confirming', needsDeliveryProof: true,
      queued: { clientId: 'receipt', content: 'offline message', createdAt: new Date(1).toISOString() },
    }]);
    Object.assign(window.electronAPI, { remoteOutbox: { list, remove, removeSession: vi.fn(async () => {}) } });
    registerDesktopRemoteOutboxHandlers({ onRehydrateMessage: makerChatStore.rehydratePersistedRemoteOptimisticSend });
    if (first === 'outbox') {
      await hydrateDesktopRemoteOutbox('owner-1');
      expect(getStickySessionDeviceId('session-1')).toBe('old-mac');
    }
    const view = render(<BotSessionView />);
    if (first === 'home') {
      await waitFor(() => expect(view.getByTestId('chat').dataset.readonly).toBe('no'));
      await act(async () => hydrateDesktopRemoteOutbox('owner-1'));
      expect(getStickySessionDeviceId('session-1')).toBeUndefined();
    }
    if (kind === 'other') {
      await view.findByRole('alert');
      expect(view.queryByTestId('chat')).toBeNull();
      expect(view.queryByText('offline message')).toBeNull();
      expect(view.queryByText('newChat.remoteOutbox.delete')).toBeNull();
      expect(remove).not.toHaveBeenCalled();
      return;
    }
    if (kind === 'legacy') {
      await view.findByText('offline message');
      expect(view.queryByTestId('chat')).toBeNull();
      expect(view.queryByText('newChat.remoteOutbox.retry')).toBeNull();
      mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const discard = view.getByText('newChat.remoteOutbox.delete');
      await act(async () => { fireEvent.click(discard); });
      expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
        description: 'newChat.remoteOutbox.deleteUnconfirmedBody',
      }));
      expect(remove).not.toHaveBeenCalled();
      expect(getStickySessionDeviceId('session-1')).toBe(first === 'home' ? undefined : 'old-mac');
      await act(async () => { fireEvent.click(discard); });
      expect(remove).toHaveBeenCalledExactlyOnceWith({ kind: 'message', sessionId: 'session-1', clientId: 'receipt' });
    } else {
      await view.findByTestId('chat');
      expect(makerChatStore.getSnapshot('session-1').pendingQueue).toMatchObject([
        { clientId: 'receipt', remoteDelivery: { state: 'unconfirmed' } },
      ]);
      expect(remove).not.toHaveBeenCalled();
    }
    expect(view.getByTestId('chat').dataset.readonly).toBe('no');
    expect(getStickySessionDeviceId('session-1')).toBeUndefined();
  });

  it('clears the old remote origin only after verifying the canonical chat on this computer', async () => {
    mocks.cloudCache = {
      enabled: true,
      selfDeviceId: 'this-mac',
      humanActorId: 'human',
      demotedBotIds: mocks.demoted,
      actors: [{ id: 'actor', externalId: 'bot-1', name: 'PR steward', avatar: null, homeDeviceId: 'this-mac' }],
    };
    mocks.cached = [readyBot];
    remoteProjectsStore.markCompanionSessionOrigin('old-mac', 'session-1');
    expect(getStickySessionDeviceId('session-1')).toBe('old-mac');
    let verify!: (profile: typeof readyBot) => void;
    vi.mocked(window.electronAPI.localDb.bots.get).mockImplementationOnce(() =>
      new Promise(resolve => { verify = resolve; }));

    const view = render(<BotSessionView />);
    expect(view.queryByTestId('chat')).toBeNull();
    expect(getStickySessionDeviceId('session-1')).toBe('old-mac');
    await act(async () => verify(readyBot));
    expect(view.getByTestId('chat').dataset.readonly).toBe('no');
    expect(getStickySessionDeviceId('session-1')).toBeUndefined();
  });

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
    expect(view.getByTestId('chat').dataset.canonicalChat).toBe('true');
    expect(getBotLastReadAt('bot-1')).toBeNull();
    act(() => mocks.read?.(3_000));
    expect(getBotLastReadAt('bot-1')).toBe(3_000);
    act(() => mocks.read?.(2_000));
    expect(getBotLastReadAt('bot-1')).toBe(3_000);
  });
  it('preserves the entry boundary and ignores message arrival without a viewport receipt', async () => {
    markBotRead('bot-1', 5_000);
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
    expect(mocks.redirectTo.at(-1)).toContain('session-1');
    expect(view.queryByTestId('chat')).toBeNull();
    expect(mocks.read).toBeUndefined();
    expect(getBotLastReadAt('bot-1')).toBe(5_000);
  });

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
