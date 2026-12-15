// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  BotImConnectionListPayload,
  BotImConnectionView,
} from '../../../../shared/botImConnection';
import type { BotProfile } from '../botStore';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  navigate: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useInRouterContext: () => true }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

import { BotChannelsPage } from '../BotChannelsPage';
import { BotImConnectionDialog } from '../BotImConnectionDialog';
import type { BotImConnectionApi } from '../botImConnectionClient';
import { BotSettingsTargetContext, type BotSettingsTarget } from '../botSettingsTarget';
import { localBotSettingsTarget } from '../localBotSettingsTarget';

function profile(id: string, name: string): BotProfile {
  return {
    id,
    name,
    description: '',
    avatar: '🧭',
    avatarColor: 'violet',
    enabled: true,
    status: 'active',
    skills: [],
    capabilities: {} as BotProfile['capabilities'],
    createdAt: 1,
    sessions: [],
  } as BotProfile;
}

const mia = profile('bot-1', 'Mia');

function connection(overrides: Partial<BotImConnectionView> = {}): BotImConnectionView {
  return {
    id: 'a1b2c3d4e5f6',
    botId: 'bot-1',
    channel: 'telegram',
    createdAt: 1,
    botContextId: '111',
    status: { kind: 'connected', appId: '111' },
    identity: { username: 'mia_bot', ownerUserId: '42' },
    ...overrides,
  };
}

function installApi(payload: BotImConnectionListPayload) {
  const api = {
    list: vi.fn(async () => payload),
    add: vi.fn(async () => ({
      connections: [...payload.connections, connection({ id: 'ffffffffffff', botContextId: '222' })],
      connection: connection({ id: 'ffffffffffff', botContextId: '222' }),
    })),
    remove: vi.fn(async () => ({ connections: [], archivedSessionIds: ['lane-1'] })),
    listAdoptable: vi.fn(async () => ({ bots: [] })),
    adopt: vi.fn(),
    onChanged: vi.fn(() => () => undefined),
    ...groupsApi,
    ...lanesApi,
  };
  Object.assign(window, { electronAPI: { botImConnection: api } });
  return api as unknown as BotImConnectionApi & typeof api;
}

let groupsApi: {
  listGroups?: ReturnType<typeof vi.fn>;
  setGroupActivation?: ReturnType<typeof vi.fn>;
} = {};

let lanesApi: {
  listLanes?: ReturnType<typeof vi.fn>;
  resetLane?: ReturnType<typeof vi.fn>;
  archiveLane?: ReturnType<typeof vi.fn>;
} = {};

beforeEach(() => {
  mocks.navigate.mockClear();
  mocks.toastError.mockClear();
  mocks.confirm.mockReset();
  mocks.confirm.mockResolvedValue(true);
  groupsApi = {};
  lanesApi = {};
});
afterEach(cleanup);

async function openConnectionDetail(platform = 'feishu') {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^bots\\.channels\\.platform\\.${platform}`) }));
}

async function expandTaskList(platform = 'feishu') {
  await openConnectionDetail(platform);
  fireEvent.click(await screen.findByRole('button', { name: /^bots\.channels\.lanes\.expand:/ }));
}

async function expandDialogTaskList() {
  fireEvent.click(await screen.findByRole('button', { name: /^bots\.channels\.lanes\.expand:/ }));
}

describe('BotChannelsPage', () => {
  it.each([false, true])('coalesces Feishu status changes for the owning companion only (owner=%s)', async ownsFeishu => {
    const api = installApi({ connections: [] });
    const getPersonalChannel = vi.fn(async ({ channel }: { channel: string }) => ({
      channel, companionBotId: channel === 'feishu' && ownsFeishu ? mia.id : null,
    }));
    Object.assign(api, { getPersonalChannel });
    const getHook = vi.fn(async () => ({ hook: {} }));
    const getState = vi.fn(async () => ({ hasSecret: true, service: 'lark', appId: 'cli_0123456789abcdef' }));
    const listeners = new Set<() => void>();
    const onStatusChange = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    Object.assign(window.electronAPI, { hookControl: { get: getHook }, feishuBot: { getState, onStatusChange } });
    const emit = () => { for (const listener of listeners) listener(); };
    const page = render(<BotChannelsPage bot={mia} />);
    await act(async () => {});
    expect(getPersonalChannel).toHaveBeenCalledTimes(5);
    expect(getHook).toHaveBeenCalledTimes(1);
    expect(getState).toHaveBeenCalledTimes(ownsFeishu ? 1 : 0);

    await act(async () => { emit(); emit(); emit(); });
    expect(getPersonalChannel).toHaveBeenCalledTimes(5);
    expect(getHook).toHaveBeenCalledTimes(1);
    expect(getState).toHaveBeenCalledTimes(ownsFeishu ? 2 : 0);
    page.unmount();
    expect(listeners.size).toBe(0);
  });

  it('starts collapsed, expands and restores only this connection task list without changing sessions', async () => {
    lanesApi = {
      listLanes: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes: [
        { sessionId: 'lane', kind: 'topic', chatId: 'group', threadId: 'topic', name: 'Release room', state: 'idle', lastActivityAt: null, contextMessageCount: 0 },
      ] })),
      resetLane: vi.fn(),
    };
    const feishuConn = connection({ channel: 'feishu' });
    const api = installApi({ connections: [feishuConn] });
    render(<BotImConnectionDialog connection={feishuConn} api={api} botName={mia.name} open />);
    const label = { platform: 'bots.channels.platform.feishu' };
    expect(await screen.findByText(`bots.channels.lanes.title:${JSON.stringify(label)}`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
    await expandDialogTaskList();
    expect(await screen.findByRole('button', { name: /^Release room/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `bots.channels.lanes.collapse:${JSON.stringify(label)}` }));
    expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
    expect(screen.getAllByText('bots.channels.platform.feishu').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: `bots.channels.lanes.expand:${JSON.stringify(label)}` }));
    expect(await screen.findByRole('button', { name: /^Release room/ })).toBeTruthy();
    expect(lanesApi.resetLane).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('opens each IM record in the ordinary task page without restarting it', async () => {
    const lanes = ['owner-dm', 'group', 'topic', 'guest-dm'].map((kind) => ({
      sessionId: `s/${kind}`, kind, chatId: '-1001', threadId: 'thread-1', name: kind,
      state: 'idle', lastActivityAt: null, contextMessageCount: 0,
    }));
    lanesApi = {
      listLanes: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes })),
      resetLane: vi.fn(),
    };
    const feishuConn = connection({ channel: 'feishu', botId: 'bot/1' });
    const api = installApi({ connections: [feishuConn] });
    render(<BotImConnectionDialog connection={feishuConn} api={api} botName={mia.name} open />);
    await expandDialogTaskList();
    for (const lane of lanes) {
      const name = lane.kind === 'owner-dm' ? 'bots.channels.lanes.ownerName' : lane.name;
      const open = await screen.findByRole('button', { name: new RegExp(`^${name}`) });
      fireEvent.click(open);
      expect(mocks.navigate).toHaveBeenLastCalledWith(`/cc-agent/${encodeURIComponent(lane.sessionId)}`);
    }
    expect(lanesApi.resetLane).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('lets the owner switch a known group to always-on per connection, and hides the section without groups', async () => {
    let activation: 'mention' | 'always' = 'mention';
    const groups = () => ({
      connectionId: 'a1b2c3d4e5f6',
      groups: [{ chatId: '-1001', chatName: 'Hulu Report', activation }],
    });
    groupsApi = {
      listGroups: vi.fn(async () => groups()),
      setGroupActivation: vi.fn(async (payload: { mode: 'mention' | 'always' }) => {
        activation = payload.mode;
        return groups();
      }),
    };
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);

    expect(await screen.findByText('Hulu Report')).toBeTruthy();
    expect(screen.getByText('bots.channels.groups.hint:{"name":"Mia"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'bots.channels.groups.mode.always' }));
    await waitFor(() =>
      expect(groupsApi.setGroupActivation).toHaveBeenCalledWith({
        id: 'a1b2c3d4e5f6',
        chatId: '-1001',
        mode: 'always',
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('radio', { name: 'bots.channels.groups.mode.always' }).getAttribute('aria-checked'),
      ).toBe('true'),
    );
  });

  it.each(['done', 'failed'] as const)('archives a channel task with %s outcome', async (outcome) => {
    const lanes = [{ sessionId: 's-topic', kind: 'topic', chatId: 'group', threadId: 'topic', name: 'Release room', state: 'idle', lastActivityAt: null, contextMessageCount: 0 }];
    mocks.confirm.mockResolvedValue(false);
    let finishArchive!: (value: { connectionId: string; lanes: typeof lanes }) => void;
    let failArchive!: (error: Error) => void;
    lanesApi = {
      listLanes: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes })),
      resetLane: vi.fn(),
      archiveLane: vi.fn(() => new Promise((resolve, reject) => {
        finishArchive = resolve;
        failArchive = reject;
      })),
    };
    const feishuConn = connection({ channel: 'feishu' });
    const api = installApi({ connections: [feishuConn] });
    render(<BotImConnectionDialog connection={feishuConn} api={api} botName={mia.name} open />);
    await expandDialogTaskList();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.lanes.archiveAria:{"lane":"Release room"}' }));
    expect(lanesApi.archiveLane).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' }));
    await waitFor(() => expect(lanesApi.archiveLane).toHaveBeenCalledWith({ id: 'a1b2c3d4e5f6', sessionId: 's-topic' }));
    expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
    await act(async () => {
      if (outcome === 'failed') failArchive(new Error('unavailable'));
      else finishArchive({ connectionId: 'a1b2c3d4e5f6', lanes: [] });
    });
    if (outcome === 'done') await waitFor(() => expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull());
    else {
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.channels.lanes.archiveFailed'));
      expect(await screen.findByRole('button', { name: /^Release room/ })).toBeTruthy();
    }
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(lanesApi.resetLane).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each(['outside', 'timeout'] as const)('dismisses inline archive confirmation on %s without changing the task', async (reason) => {
    const lanes = [{ sessionId: 's-topic', kind: 'topic', chatId: 'group', threadId: 'topic', name: 'Release room', state: 'idle', lastActivityAt: null, contextMessageCount: 0 }];
    lanesApi = {
      listLanes: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes })),
      archiveLane: vi.fn(),
      resetLane: vi.fn(),
    };
    const feishuConn = connection({ channel: 'feishu' });
    const api = installApi({ connections: [feishuConn] });
    render(<BotImConnectionDialog connection={feishuConn} api={api} botName={mia.name} open />);
    await expandDialogTaskList();
    const archive = await screen.findByRole('button', { name: 'bots.channels.lanes.archiveAria:{"lane":"Release room"}' });
    vi.useFakeTimers();
    try {
      fireEvent.click(archive);
      expect(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' })).toBeTruthy();
      if (reason === 'timeout') act(() => { vi.advanceTimersByTime(4000); });
      else fireEvent.mouseDown(document.body);
      expect(screen.queryByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' })).toBeNull();
      expect(screen.getByRole('button', { name: 'bots.channels.lanes.archiveAria:{"lane":"Release room"}' })).toBeTruthy();
      expect(lanesApi.archiveLane).not.toHaveBeenCalled();
      expect(lanesApi.resetLane).not.toHaveBeenCalled();
      expect(mocks.confirm).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('does not restore an archived task when an older list request arrives late', async () => {
    const lanes = [{ sessionId: 's-topic', kind: 'topic', chatId: 'group', threadId: 'topic', name: 'Release room', state: 'idle', lastActivityAt: null, contextMessageCount: 0 }];
    let finishOldRead!: (value: { connectionId: string; lanes: typeof lanes }) => void;
    lanesApi = {
      listLanes: vi.fn().mockResolvedValueOnce({ connectionId: 'a1b2c3d4e5f6', lanes })
        .mockImplementationOnce(() => new Promise((resolve) => { finishOldRead = resolve; })),
      resetLane: vi.fn(),
      archiveLane: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes: [] })),
    };
    const feishuConn = connection({ channel: 'feishu' });
    const api = installApi({ connections: [feishuConn] });
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    try {
      await act(async () => { render(<BotImConnectionDialog connection={feishuConn} api={api} botName={mia.name} open />); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^bots\.channels\.lanes\.expand:/ })); });
      await act(async () => { vi.advanceTimersByTime(16); });
      const archive = screen.getByRole('button', { name: 'bots.channels.lanes.archiveAria:{"lane":"Release room"}' });
      await act(async () => { vi.advanceTimersByTime(20_000); });
      await act(async () => { fireEvent.click(archive); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' })); });
      expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
      await act(async () => { finishOldRead({ connectionId: 'a1b2c3d4e5f6', lanes }); });
      expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
    } finally {
      vi.useRealTimers();
      visibility.mockRestore();
    }
  });

  it('starts one hidden task over through the connection it belongs to', async () => {
    const lanes = [
      { sessionId: 's-main', kind: 'owner-dm', chatId: null, threadId: null, name: null, state: 'idle', lastActivityAt: null, contextMessageCount: 0 },
      { sessionId: 's-group', kind: 'group', chatId: '-1001', threadId: null, name: 'Hulu Report', state: 'failed', lastActivityAt: null, contextMessageCount: 0 },
    ];
    lanesApi = {
      listLanes: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes })),
      resetLane: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes })),
    };
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);
    await expandDialogTaskList();

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.lanes.resetAria:{"lane":"Hulu Report"}' }));
    await waitFor(() =>
      expect(lanesApi.resetLane).toHaveBeenCalledWith({ id: 'a1b2c3d4e5f6', sessionId: 's-group' }),
    );
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'bots.channels.lanes.resetConfirm.description:{"name":"Mia"}' }),
    );
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(lanesApi.resetLane).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('does not start a hidden task over when the owner cancels', async () => {
    mocks.confirm.mockResolvedValue(false);
    lanesApi = {
      listLanes: vi.fn(async () => ({
        connectionId: 'a1b2c3d4e5f6',
        lanes: [{ sessionId: 's-main', kind: 'owner-dm', chatId: null, threadId: null, name: null, state: 'running', lastActivityAt: null, contextMessageCount: 0 }],
      })),
      resetLane: vi.fn(),
    };
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);
    await expandDialogTaskList();

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.lanes.resetAria:{"lane":"bots.channels.lanes.ownerName"}' }));
    await waitFor(() =>
      expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'bots.channels.lanes.resetConfirm.ownerDescription:{"name":"Mia"}' }),
      ),
    );
    expect(lanesApi.resetLane).not.toHaveBeenCalled();
    expect(screen.getByText('bots.channels.lanes.empty:{"name":"Mia"}')).toBeTruthy();
  });

  it('does not render the groups section when the bot has not seen any group yet', async () => {
    groupsApi = {
      listGroups: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', groups: [] })),
      setGroupActivation: vi.fn(),
    };
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);
    await waitFor(() => expect(groupsApi.listGroups).toHaveBeenCalled());
    expect(screen.queryByText('bots.channels.groups.title')).toBeNull();
  });

  it('shows the empty state with shared-memory note, and shows the external note in the connection dialog', async () => {
    installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);

    expect(await screen.findByText('bots.channels.empty:{"name":"Mia"}')).toBeTruthy();
    expect(screen.queryByText('bots.channels.externalNote:{"name":"Mia"}')).toBeNull();
    expect(screen.getByText('bots.channels.sharedMemoryNote:{"name":"Mia"}')).toBeTruthy();

    cleanup();
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);
    expect(await screen.findByText('bots.channels.externalNote:{"name":"Mia"}')).toBeTruthy();
  });

  it('lists only this teammate’s connections with identity and status, routes local platforms directly to Settings, and removes in dialog after confirmation', async () => {
    const tgConn = connection();
    const api = installApi({
      connections: [
        tgConn,
        connection({
          id: 'b2c3d4e5f6a1',
          botId: 'bot-2',
          channel: 'feishu',
          service: 'lark',
          botContextId: 'cli_other',
          status: { kind: 'idle' },
          identity: { username: null, ownerUserId: null },
        }),
        connection({
          id: 'c3d4e5f6a1b2',
          channel: 'feishu',
          service: 'lark',
          botContextId: 'cli_a1b2c3d4e5f6',
          status: { kind: 'error', reason: 'app secret rejected' },
          identity: { username: null, ownerUserId: null },
        }),
      ],
    });
    render(<BotChannelsPage bot={mia} />);

    const telegramRow = await screen.findByRole('button', { name: /^bots\.channels\.platform\.telegram/ });
    const larkRow = screen.getByRole('button', { name: /^bots\.channels\.platform\.lark/ });
    expect(screen.queryByText('cli_other')).toBeNull();
    expect(within(telegramRow).getByText('@mia_bot')).toBeTruthy();
    expect(within(telegramRow).getByText(/bots\.channels\.status\.connected/)).toBeTruthy();
    expect(within(larkRow).getByText('cli_a1b2••••e5f6')).toBeTruthy();
    expect(within(larkRow).getByText(/bots\.channels\.status\.error · app secret rejected/)).toBeTruthy();

    fireEvent.click(telegramRow);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot&imApp=telegram&imConn=a1b2c3d4e5f6');
    fireEvent.click(larkRow);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot&imApp=feishu&imConn=c3d4e5f6a1b2');
    expect(screen.queryByRole('dialog')).toBeNull();

    cleanup();
    const onApplied = vi.fn();
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open onApplied={onApplied} />);
    fireEvent.click(await screen.findByRole('button', { name: /bots\.channels\.removeAria/ }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith({ id: 'a1b2c3d4e5f6' }));
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'bots.channels.removeConfirm.description:{"name":"Mia"}' }),
    );
    expect(onApplied).toHaveBeenCalledWith({ connections: [], archivedSessionIds: ['lane-1'] });
  });
});

describe('BotChannelsPage with a window API that is not identity-stable', () => {
  it('reads the connection list once, however often it renders', async () => {
    const list = vi.fn(async () => ({ connections: [connection()] }));
    Object.assign(window, { electronAPI: {
      get botImConnection() { return { list, onChanged: () => () => undefined }; },
    } });
    render(<BotChannelsPage bot={mia} />);
    expect(await screen.findByText('bots.channels.platform.telegram')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20)); // real-wait: let a would-be render loop show itself
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe('BotChannelsPage for a teammate on another computer', () => {
  function renderRemote(api: Record<string, unknown>, channels: Partial<BotSettingsTarget['channels']> = {}) {
    const own = installApi({ connections: [] });
    const target = {
      ...localBotSettingsTarget,
      kind: 'remote',
      deviceId: 'mac',
      deviceName: 'Studio',
      channels: { im: api, canEnterCredentials: false, wechat: null, x: null, ...channels },
    } as unknown as BotSettingsTarget;
    render(
      <BotSettingsTargetContext.Provider value={target}>
        <BotChannelsPage bot={mia} />
      </BotSettingsTargetContext.Provider>,
    );
    return own;
  }
  const remoteApi = (extra: Record<string, unknown> = {}) => ({
    list: vi.fn(async () => ({ connections: [connection()] })),
    add: vi.fn(async () => { throw new Error('credentials never travel'); }),
    remove: vi.fn(async () => ({ connections: [], archivedSessionIds: [] })),
    listAdoptable: vi.fn(async () => ({ bots: [] })),
    adopt: vi.fn(),
    onChanged: vi.fn(() => () => undefined),
    ...extra,
  });

  it('lists and removes connections through the other computer, never this window', async () => {
    const api = remoteApi();
    const own = renderRemote(api);
    await openConnectionDetail('telegram');
    fireEvent.click(await screen.findByRole('button', { name: /bots\.channels\.removeAria/ }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith({ id: 'a1b2c3d4e5f6' }));
    expect(own.list).not.toHaveBeenCalled();
    expect(own.remove).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses only the target archive capability (supported=%s)', async (supported) => {
    const lane = { sessionId: 'remote-lane', kind: 'group', chatId: 'remote-group', name: 'Remote room',
      state: 'idle', lastActivityAt: null, contextMessageCount: 0 };
    lanesApi = { listLanes: vi.fn(), resetLane: vi.fn(), archiveLane: vi.fn() };
    const archiveLane = vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes: [] }));
    const resetLane = vi.fn();
    const api = remoteApi({
      listLanes: vi.fn(async () => ({ connectionId: 'a1b2c3d4e5f6', lanes: [lane] })),
      resetLane,
      ...(supported ? { archiveLane } : {}),
    });
    const own = renderRemote(api);
    await expandTaskList('telegram');
    const open = await screen.findByRole('button', { name: /^Remote room/ });
    expect((open as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(open);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/cc-agent/remote-lane?device=mac');
    const archive = screen.queryByRole('button', { name: 'bots.channels.lanes.archiveAria:{"lane":"Remote room"}' });
    if (supported) {
      expect(archive).toBeTruthy();
      fireEvent.click(archive!);
      fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' }));
      await waitFor(() => expect(archiveLane).toHaveBeenCalledWith({ id: 'a1b2c3d4e5f6', sessionId: 'remote-lane' }));
    } else expect(archive).toBeNull();
    expect(own.listLanes).not.toHaveBeenCalled();
    expect(own.archiveLane).not.toHaveBeenCalled();
    expect(resetLane).not.toHaveBeenCalled();
  });

  it('shows the official X assignment of the other computer collapsed by default and changes it after expanding', async () => {
    const x = {
      get: vi.fn(async () => ({ available: true, enabled: true, connected: true, companionBotId: null as string | null })),
      setCompanion: vi.fn(async () => ({ companionBotId: 'bot-1' })),
    };
    renderRemote(remoteApi(), { x });
    const card = await screen.findByRole('region', { name: 'settings.tina.prefs.providerX' });
    const trigger = within(card).getByRole('button', { name: /settings\.tina\.prefs\.providerX/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.bind' }));
    await waitFor(() => expect(x.setCompanion).toHaveBeenCalledWith(true, null));
    expect(await screen.findByRole('button', { name: 'bots.channels.officialX.remove' })).toBeTruthy();
  });

  it('asks to connect X on the other computer when its account is not signed in there', async () => {
    const x = {
      get: vi.fn(async () => ({ available: true, enabled: false, connected: false, companionBotId: null })),
      setCompanion: vi.fn(),
    };
    renderRemote(remoteApi(), { x });
    const card = await screen.findByRole('region', { name: 'settings.tina.prefs.providerX' });
    fireEvent.click(within(card).getByRole('button', { name: /settings\.tina\.prefs\.providerX/ }));
    expect(await screen.findByText(/bots\.remoteSettings\.finishOnHost:.*Studio/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.channels.officialX.bind' })).toBeNull();
  });

  it.each([
    [null, 'settings.remoteControl.hook.x.guide.riskWorkdirBody'],
    ['bot-1', 'bots.channels.officialX.riskBody'],
  ])('explains how X questions work and that replies are public, naming the computer that runs them (assigned to %s)', async (companionBotId, riskKey) => {
    const x = {
      get: vi.fn(async () => ({ available: true, enabled: true, connected: true, companionBotId })),
      setCompanion: vi.fn(),
    };
    renderRemote(remoteApi(), { x });
    const card = await screen.findByRole('region', { name: 'settings.tina.prefs.providerX' });
    fireEvent.click(within(card).getByRole('button', { name: /settings\.tina\.prefs\.providerX/ }));
    expect(within(card).getByText('settings.remoteControl.hook.x.guide.riskPublicBody')).toBeTruthy();
    expect(within(card).getByText(riskKey)).toBeTruthy();
    expect(within(card).getByText('settings.remoteControl.hook.x.guide.withdrawBody')).toBeTruthy();
    expect(within(card).getByText(/settings\.remoteControl\.hook\.x\.guide\.usageBodyOnDevice:.*Studio/)).toBeTruthy();
    expect(within(card).queryByText('settings.remoteControl.hook.x.guide.usageBody')).toBeNull();
  });

  it('keeps the other computer’s X assignment when the confirmation is cancelled', async () => {
    const x = {
      get: vi.fn(async () => ({ available: true, enabled: true, connected: true, companionBotId: null as string | null })),
      setCompanion: vi.fn(),
    };
    mocks.confirm.mockResolvedValueOnce(false);
    renderRemote(remoteApi(), { x });
    const card = await screen.findByRole('region', { name: 'settings.tina.prefs.providerX' });
    fireEvent.click(within(card).getByRole('button', { name: /settings\.tina\.prefs\.providerX/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.bind' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(x.setCompanion).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'bots.channels.officialX.bind' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('BotChannelsPage unified Settings handover and legacy preload compatibility', () => {
  it('lists handed-over WeChat and X with live status and account, linking directly to Settings without leaking project tables', async () => {
    installApi({ connections: [] });
    let wechatCompanion: string | null = 'bot-1';
    const wechatListeners = new Set<() => void>();
    const wechatStateListeners = new Set<(state: { phase: string; bound: boolean; queuedTasks: number }) => void>();
    Object.assign(window.electronAPI, {
      wechatBot: {
        getState: vi.fn(async () => ({ phase: 'connected', bound: true, queuedTasks: 0 })),
        getChannelSettings: vi.fn(async () => ({ version: 1, workingDir: null, workingDirAvailable: true, companionBotId: wechatCompanion })),
        onStateChange: (listener: (state: { phase: string; bound: boolean; queuedTasks: number }) => void) => {
          wechatStateListeners.add(listener);
          return () => wechatStateListeners.delete(listener);
        },
        onChannelSettingsChange: (listener: () => void) => {
          wechatListeners.add(listener);
          return () => wechatListeners.delete(listener);
        },
        setCompanion: vi.fn(),
      },
      hookControl: {
        get: vi.fn(async () => ({
          hook: {
            enabled: true,
            status: 'connected',
            workspaces: { cindy: '/code/cindy' },
            x: {
              enabled: true,
              status: 'connected',
              companionBotId: 'bot-1',
              binding: { state: 'confirmed', principalName: 'cindymaker', principalId: '10001' },
            },
          },
        })),
        setXCompanion: vi.fn(),
        onStatusChanged: vi.fn(() => () => undefined),
      },
    });
    render(<BotChannelsPage bot={mia} />);
    const wechatRow = await screen.findByRole('button', { name: /settings\.imBot\.apps\.wechat/ });
    const xRow = screen.getByRole('button', { name: /settings\.imBot\.apps\.x/ });
    expect(await within(wechatRow).findByText('settings.wechatBot.status.connected')).toBeTruthy();
    expect(within(xRow).getByText('@cindymaker')).toBeTruthy();
    expect(within(xRow).getByText('bots.channels.status.connected')).toBeTruthy();
    expect(screen.queryByText('settings.remoteControl.hook.form.workspacesCardTitle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.channels.officialX.bind' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.channels.add.button' })).toBeNull();
    expect(document.getElementById('companion-im-wechat-trigger')).toBeNull();

    await act(async () => {
      for (const listener of wechatStateListeners) listener({ phase: 'needs_reauth', bound: true, queuedTasks: 0 });
    });
    expect(await within(wechatRow).findByText('settings.wechatBot.status.needsReauth')).toBeTruthy();

    fireEvent.click(wechatRow);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot&imApp=wechat');
    fireEvent.click(xRow);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot&imApp=x');
    fireEvent.click(screen.getByRole('button', { name: 'bots.channels.manageMoreInSettings' }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot');

    wechatCompanion = null;
    await act(async () => {
      for (const listener of wechatListeners) listener();
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /settings\.imBot\.apps\.wechat/ })).toBeNull();
      expect(screen.getByRole('button', { name: /settings\.imBot\.apps\.x/ })).toBeTruthy();
    });
  });

  it('shows a single Settings redirect card when empty or when older preload APIs are absent', async () => {
    installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);
    const entry = await screen.findByRole('button', { name: /bots\.channels\.emptyTitle/ });
    expect(screen.queryByRole('button', { name: 'bots.channels.add.button' })).toBeNull();
    fireEvent.click(entry);
    expect(mocks.navigate).toHaveBeenCalledWith('/settings?tab=im-bot');
  });
});

it.each([false, true])('edits iMessage settings with a blank password and refreshes groups (existing group: %s)', async existingGroup => {
  const payload = { connections: [connection({ channel: 'imessage' })] };
  let saved = false;
  const groupPayload = () => ({ connectionId: payload.connections[0].id, groups: saved
    ? [{ chatId: 'any;+;new-group', chatName: 'New group', activation: 'mention' }]
    : existingGroup ? [{ chatId: 'any;+;old-group', chatName: 'Old group', activation: 'mention' }] : [] });
  groupsApi = { listGroups: vi.fn(async () => groupPayload()), setGroupActivation: vi.fn(async () => groupPayload()) };
  const api = installApi(payload);
  const getIMessageConfig = vi.fn(async () => ({ serverUrl: 'http://127.0.0.1:1234', ownerAddress: 'owner@example.test',
    chatGuids: ['any;-;owner@example.test'], listenHost: '127.0.0.1', listenPort: 18747 }));
  const updateIMessageConfig = vi.fn(async () => { saved = true; return payload; });
  Object.assign(api, { getIMessageConfig, updateIMessageConfig });
  render(<BotChannelsPage bot={mia} />);
  await openConnectionDetail('imessage');
  await waitFor(() => expect(groupsApi.listGroups).toHaveBeenCalled());
  if (existingGroup) expect(await screen.findByText('Old group')).toBeTruthy();
  else expect(screen.queryByText('bots.channels.groups.title')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.edit.button' }));
  const dialog = await screen.findByRole('dialog', { name: 'bots.channels.edit.title' });
  expect((within(dialog).getByLabelText('bots.channels.add.imessage.passwordLabel') as HTMLInputElement).value).toBe('');
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.listenPortLabel'), { target: { value: '18748' } });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.chatGuidsLabel'), { target: { value: 'any;-;owner@example.test, any;+;new-group' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.edit.save' }));
  await waitFor(() => expect(updateIMessageConfig).toHaveBeenCalledWith({ id: payload.connections[0].id,
    config: expect.objectContaining({ listenPort: 18748, password: '', serverUrl: 'http://127.0.0.1:1234' }) }));
  expect(api.add).not.toHaveBeenCalled();
  expect(api.remove).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'bots.channels.edit.title' })).toBeNull());
  expect(await screen.findByText('New group')).toBeTruthy();
  expect(screen.queryByText('Old group')).toBeNull();
  expect(screen.getByRole('radio', { name: 'bots.channels.groups.mode.always' })).toBeTruthy();
});

it('loads and polls IM lanes only while the task section is expanded', async () => {
  vi.useFakeTimers();
  try {
    lanesApi = {
      listLanes: vi.fn(async () => ({
        connectionId: 'a1b2c3d4e5f6',
        lanes: [
          {
            sessionId: 'lane',
            kind: 'topic',
            chatId: 'group',
            threadId: 'topic',
            name: 'Release room',
            state: 'idle',
            lastActivityAt: null,
            contextMessageCount: 0,
          },
        ],
      })),
      resetLane: vi.fn(),
    };
    const feishuConn = connection({ channel: 'feishu' });
    const api = installApi({ connections: [feishuConn] });
    render(<BotImConnectionDialog connection={feishuConn} api={api} botName={mia.name} open />);
    const label = { platform: 'bots.channels.platform.feishu' };
    expect(screen.getByText(`bots.channels.lanes.title:${JSON.stringify(label)}`)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(lanesApi.listLanes).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: `bots.channels.lanes.expand:${JSON.stringify(label)}` }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(lanesApi.listLanes).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(lanesApi.listLanes).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: `bots.channels.lanes.collapse:${JSON.stringify(label)}` }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    expect(lanesApi.listLanes).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('adds a local iMessage connection from BotChannelsPage and hides the create action on remote targets', async () => {
  const created = connection({ id: 'imsg-1', channel: 'imessage', botContextId: 'imessage-imsg-1' });
  const api = installApi({ connections: [] });
  api.add.mockResolvedValueOnce({ connections: [created], connection: created });

  render(<BotChannelsPage bot={mia} />);
  const addButton = await screen.findByRole('button', {
    name: 'bots.channels.add.button bots.channels.platform.imessage',
  });
  fireEvent.click(addButton);

  const dialog = await screen.findByRole('dialog', {
    name: `bots.channels.add.title:${JSON.stringify({ name: mia.name })}`,
  });
  const submit = within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' });
  expect((submit as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.serverUrlLabel'), {
    target: { value: 'http://127.0.0.1:1234' },
  });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.passwordLabel'), {
    target: { value: 'secret-pass' },
  });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.ownerAddressLabel'), {
    target: { value: 'owner@example.test' },
  });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.chatGuidsLabel'), {
    target: { value: 'any;-;owner@example.test, any;+;team-room' },
  });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.listenHostLabel'), {
    target: { value: '127.0.0.1' },
  });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.listenPortLabel'), {
    target: { value: '18749' },
  });

  expect((submit as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(submit);

  await waitFor(() =>
    expect(api.add).toHaveBeenCalledWith({
      botId: mia.id,
      channel: 'imessage',
      serverUrl: 'http://127.0.0.1:1234',
      password: 'secret-pass',
      ownerAddress: 'owner@example.test',
      groupAliases: [mia.name],
      chatGuids: ['any;-;owner@example.test', 'any;+;team-room'],
      listenHost: '127.0.0.1',
      listenPort: 18749,
    }),
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('imessage••••sg-1')).toBeTruthy();

  cleanup();
  const remoteApi = installApi({ connections: [] });
  render(
    <BotSettingsTargetContext.Provider
      value={{
        ...localBotSettingsTarget,
        kind: 'remote',
        deviceId: 'remote-mac',
        deviceName: 'Studio',
        channels: { im: remoteApi, canEnterCredentials: false, wechat: null, x: null },
      }}
    >
      <BotChannelsPage bot={mia} />
    </BotSettingsTargetContext.Provider>,
  );
  expect(await screen.findByText('bots.channels.emptyTitle')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'bots.channels.add.button bots.channels.platform.imessage' }),
  ).toBeNull();
});
