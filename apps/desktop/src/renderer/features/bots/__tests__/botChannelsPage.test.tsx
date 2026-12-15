// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';

import type {
  BotImConnectionListPayload,
  BotImConnectionView,
  BotImPluginConnectionView,
} from '../../../../shared/botImConnection';
import type { BotProfile } from '../botStore';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  navigate: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('qrcode', () => ({ toDataURL: vi.fn(async () => 'data:image/png;base64,qr') }));

vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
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
  const registrationListeners = new Set<
    (status: { status: string; runId?: number; error?: string }) => void
  >();
  const api = {
    list: vi.fn(async () => payload),
    add: vi.fn(async () => ({
      connections: [...payload.connections, connection({ id: 'ffffffffffff', botContextId: '222' })],
      connection: connection({ id: 'ffffffffffff', botContextId: '222' }),
    })),
    remove: vi.fn(async () => ({ connections: [], archivedSessionIds: ['lane-1'] })),
    feishuRegistrationBegin: vi.fn(async () => ({
      ok: true,
      userCode: 'CODE',
      verificationUrl: 'https://example.test/authorize',
      expiresIn: 60,
      runId: 7,
    })),
    feishuRegistrationCancel: vi.fn(async () => ({ ok: true })),
    onFeishuRegistrationStatus: vi.fn(
      (listener: (status: { status: string; runId?: number; error?: string }) => void) => {
        registrationListeners.add(listener);
        return () => registrationListeners.delete(listener);
      },
    ),
    onChanged: vi.fn(() => () => undefined),
    ...groupsApi,
    ...lanesApi,
    emitRegistration(status: { status: string; runId?: number; error?: string }) {
      for (const listener of registrationListeners) listener(status);
    },
  };
  Object.assign(window, { electronAPI: { botImConnection: api } });
  return api;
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
afterEach(() => {
  cleanup();
  __resetInstalledGhostsStoreForTest();
});

const pluginId = '_ns__local__acme-chat';
const acmePlugin = {
  instanceKey: pluginId,
  enabled: true,
  manifest: { id: 'acme-chat', name: 'Acme Adapter', imEntrance: true, imEntranceMetadata: { name: 'Acme Chat' }, agent: { tasks: true, targets: true } },
};
const pluginConnection: BotImPluginConnectionView = {
  id: '111111111111', botId: mia.id, pluginId, name: 'Acme Chat', availability: 'enabled', status: { kind: 'connected' },
};

function installPluginRoster(ghosts: unknown[]) {
  const listeners = new Set<(payload: { ghosts: unknown[] }) => void>();
  Object.assign(window.electronAPI, {
    ghosts: {
      listSync: () => ({ ghosts }),
      onChanged: (listener: (payload: { ghosts: unknown[] }) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  });
  return (next: unknown[]) => {
    ghosts = next;
    for (const listener of listeners) listener({ ghosts: next });
  };
}

async function expandTaskList() {
  fireEvent.click(await screen.findByRole('button', { name: /^bots\.channels\.lanes\.expand:/ }));
}

async function choosePluginPlatform() {
  fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
  const picker = within(screen.getByRole('dialog'));
  expect(picker.getByRole('heading', { name: 'bots.channels.plugin.platforms' })).toBeTruthy();
  fireEvent.click(picker.getByRole('button', { name: 'Acme Chat' }));
  return within(screen.getByRole('dialog'));
}

describe('BotChannelsPage', () => {
  it('offers plugin platforms in Add platform and requires an explicit connection', async () => {
    const api = installApi({ connections: [] });
    const bindPlugin = vi.fn(async () => ({ connections: [], pluginConnections: [pluginConnection] }));
    Object.assign(api, { bindPlugin });
    installPluginRoster([
      acmePlugin,
      { ...acmePlugin, instanceKey: 'disabled', enabled: false, manifest: { ...acmePlugin.manifest, name: 'Disabled' } },
      { ...acmePlugin, instanceKey: 'unapproved', manifest: { ...acmePlugin.manifest, agent: { tasks: true } } },
    ]);
    render(<BotChannelsPage bot={mia} />);
    expect(await screen.findByText('bots.channels.empty:{"name":"Mia"}')).toBeTruthy();
    expect(screen.queryByText('Acme Chat')).toBeNull();
    const dialog = await choosePluginPlatform();
    expect(bindPlugin).not.toHaveBeenCalled();
    const submit = dialog.getByRole('button', { name: 'bots.channels.plugin.bind.action' }) as HTMLButtonElement;
    expect(dialog.getByText('bots.channels.plugin.bind.privateAccess:{"name":"Mia"}')).toBeTruthy();
    fireEvent.change(dialog.getByLabelText('bots.channels.plugin.bind.senderLabel'), { target: { value: 'sender-42' } });
    expect(submit.disabled).toBe(true);
    expect(dialog.getByRole('alert').textContent).toBe('bots.channels.plugin.bind.pairRequired');
    fireEvent.change(dialog.getByLabelText('bots.channels.plugin.bind.routeLabel'), { target: { value: 'account:direct:42' } });
    fireEvent.click(submit);
    await screen.findByText('bots.channels.status.connected');
    expect(bindPlugin).toHaveBeenCalledWith({
      channel: 'plugin', botId: mia.id, pluginId, ownerSenderId: 'sender-42', ownerRouteKey: 'account:direct:42',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'bots.channels.add.button' })));
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Acme Chat' })).toBeNull();
  });

  it('offers one-click pairing candidates in the plugin bind dialog with collapsible manual fallback', async () => {
    const api = installApi({
      connections: [],
      pluginPairingCandidates: {
        [pluginId]: [
          { label: 'Alice (10001)', senderId: '10001', routeKey: 'acme:dm:10001' },
        ],
      },
    });
    const bindPlugin = vi.fn(async () => ({
      connections: [],
      pluginConnections: [{ ...pluginConnection, ownerSenderId: '10001', ownerRouteKey: 'acme:dm:10001' }],
    }));
    Object.assign(api, { bindPlugin });
    installPluginRoster([acmePlugin]);
    render(<BotChannelsPage bot={mia} />);
    await screen.findByText('bots.channels.empty:{"name":"Mia"}');
    const dialog = await choosePluginPlatform();
    expect(dialog.queryByLabelText('bots.channels.plugin.bind.senderLabel')).toBeNull();
    fireEvent.click(dialog.getByRole('radio', { name: /Alice \(10001\)/ }));
    fireEvent.click(dialog.getByRole('button', { name: 'bots.channels.plugin.bind.manualToggle' }));
    expect(dialog.getByLabelText<HTMLInputElement>('bots.channels.plugin.bind.senderLabel').value).toBe('10001');
    expect(dialog.getByLabelText<HTMLInputElement>('bots.channels.plugin.bind.routeLabel').value).toBe('acme:dm:10001');
    fireEvent.click(dialog.getByRole('button', { name: 'bots.channels.plugin.bind.action' }));
    await waitFor(() => expect(bindPlugin).toHaveBeenCalledWith({
      channel: 'plugin',
      botId: mia.id,
      pluginId,
      ownerSenderId: '10001',
      ownerRouteKey: 'acme:dm:10001',
    }));
  });

  it('prefills, saves and clears private chat access on the same connection', async () => {
    const paired = { ...pluginConnection, ownerSenderId: 'a'.repeat(129), ownerRouteKey: 'r'.repeat(256) };
    const api = installApi({ connections: [], pluginConnections: [paired] });
    const bindPlugin = vi.fn(async (input: { ownerSenderId?: string; ownerRouteKey?: string }) => ({
      connections: [], pluginConnections: [{ ...pluginConnection, ownerSenderId: input.ownerSenderId, ownerRouteKey: input.ownerRouteKey }],
    }));
    Object.assign(api, { bindPlugin });
    installPluginRoster([acmePlugin]);
    render(<BotChannelsPage bot={mia} />);
    await screen.findByText('bots.channels.plugin.privateChatConfigured');
    const openEdit = () => {
      fireEvent.click(screen.getByRole('button', { name: /^bots\.channels\.plugin\.edit\.title:/ }));
      const dialog = within(screen.getByRole('dialog'));
      return {
        sender: dialog.getByLabelText<HTMLInputElement>('bots.channels.plugin.bind.senderLabel'),
        route: dialog.getByLabelText<HTMLInputElement>('bots.channels.plugin.bind.routeLabel'),
        save: dialog.getByRole<HTMLButtonElement>('button', { name: 'bots.channels.plugin.edit.action' }),
      };
    };
    let { sender, route, save } = openEdit();
    expect(sender.value).toBe(paired.ownerSenderId);
    expect(route.value).toBe(paired.ownerRouteKey);
    expect(save.disabled).toBe(true);
    const validSender = 'b'.repeat(128);
    fireEvent.change(sender, { target: { value: validSender } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const target = { channel: 'plugin', botId: mia.id, pluginId, connectionId: pluginConnection.id };
    expect(bindPlugin).toHaveBeenLastCalledWith({ ...target, ownerSenderId: validSender, ownerRouteKey: paired.ownerRouteKey });

    ({ sender, route, save } = openEdit());
    expect(sender.value).toBe(validSender);
    expect(route.value).toBe(paired.ownerRouteKey);
    fireEvent.change(sender, { target: { value: '' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(route, { target: { value: '' } });
    fireEvent.click(save);
    await screen.findByText('bots.channels.plugin.privateChatUnconfigured');
    expect(bindPlugin).toHaveBeenLastCalledWith(target);
    expect(api.remove).not.toHaveBeenCalled();
    expect(screen.getByText('bots.channels.status.connected')).toBeTruthy();
  });

  it('opens plugin settings from the connection dialog without saving', async () => {
    const api = installApi({ connections: [] });
    const bindPlugin = vi.fn();
    Object.assign(api, { bindPlugin });
    installPluginRoster([acmePlugin]);
    render(<BotChannelsPage bot={mia} />);
    const dialog = await choosePluginPlatform();
    fireEvent.click(dialog.getByRole('button', { name: 'bots.channels.plugin.bind.openSettings' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/plugins?ghost=' + encodeURIComponent(pluginId));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bindPlugin).not.toHaveBeenCalled();
  });

  it('keeps plugin lanes and recovery actions visible through disable, uninstall and re-enable', async () => {
    const lane = { sessionId: 'plugin/session', kind: 'group', name: 'Design room', state: 'idle',
      chatId: 'room', threadId: null, lastActivityAt: null, contextMessageCount: 0 };
    const initial = { connectionId: pluginConnection.id, lanes: [lane] };
    lanesApi = {
      listLanes: vi.fn(async () => initial),
      resetLane: vi.fn(async () => initial),
      archiveLane: vi.fn(async () => ({ ...initial, lanes: [] })),
    };
    const api = installApi({ connections: [], pluginConnections: [pluginConnection] });
    Object.assign(api, { bindPlugin: vi.fn() });
    const publishRoster = installPluginRoster([acmePlugin]);
    render(<BotChannelsPage bot={mia} />);
    await expandTaskList();
    fireEvent.click(await screen.findByRole('button', { name: /^Design room/ }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/cc-agent/plugin%2Fsession');
    expect(lanesApi.listLanes).toHaveBeenCalledWith({ id: pluginConnection.id });
    fireEvent.click(screen.getByRole('button', { name: /^bots\.channels\.lanes\.resetAria:/ }));
    await waitFor(() => expect(lanesApi.resetLane).toHaveBeenCalledWith({ id: pluginConnection.id, sessionId: lane.sessionId }));
    await screen.findByRole('status');
    fireEvent.click(screen.getByRole('button', { name: /^bots\.channels\.lanes\.archiveAria:/ }));
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' }));
    expect(lanesApi.archiveLane).toHaveBeenCalledWith({ id: pluginConnection.id, sessionId: lane.sessionId });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Design room/ })).toBeNull());

    function publish(availability: BotImPluginConnectionView['availability']) {
      api.list.mockResolvedValue({ connections: [], pluginConnections: [{ ...pluginConnection, availability }] });
      act(() => publishRoster(availability === 'uninstalled' ? [] : [{ ...acmePlugin, enabled: availability === 'enabled' }]));
    }
    publish('disabled');
    expect(await screen.findByText('bots.channels.plugin.disabled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.channels.plugin.settings' }));
    expect(mocks.navigate).toHaveBeenLastCalledWith(`/plugins?ghost=${encodeURIComponent(pluginId)}`);
    publish('uninstalled');
    expect(await screen.findByText('bots.channels.plugin.uninstalled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.channels.plugin.find' }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/plugins');
    publish('enabled');
    expect(await screen.findByText('bots.channels.status.connected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^bots\.channels\.removeAria:/ }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith({ id: pluginConnection.id }));
    expect(await screen.findByText('bots.channels.empty:{"name":"Mia"}')).toBeTruthy();
    expect(screen.queryByText('bots.channels.status.connected')).toBeNull();
  });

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
    installApi({ connections: [connection({ channel: 'feishu' })] });
    render(<BotChannelsPage bot={mia} />);
    const label = { platform: 'bots.channels.platform.feishu' };
    expect(await screen.findByText(`bots.channels.lanes.title:${JSON.stringify(label)}`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
    await expandTaskList();
    expect(await screen.findByRole('button', { name: /^Release room/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `bots.channels.lanes.collapse:${JSON.stringify(label)}` }));
    expect(screen.queryByRole('button', { name: /^Release room/ })).toBeNull();
    expect(screen.getByText('bots.channels.platform.feishu')).toBeTruthy();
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
    installApi({ connections: [connection({ channel: 'feishu', botId: 'bot/1' })] });
    render(<BotChannelsPage bot={{ ...mia, id: 'bot/1' }} />);
    await expandTaskList();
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
    installApi({ connections: [connection()] });
    render(<BotChannelsPage bot={mia} />);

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
    installApi({ connections: [connection({ channel: 'feishu' })] });
    render(<BotChannelsPage bot={mia} />);
    await expandTaskList();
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
    installApi({ connections: [connection({ channel: 'feishu' })] });
    render(<BotChannelsPage bot={mia} />);
    await expandTaskList();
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
    installApi({ connections: [connection({ channel: 'feishu' })] });
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    try {
      await act(async () => { render(<BotChannelsPage bot={mia} />); });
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
    installApi({ connections: [connection()] });
    render(<BotChannelsPage bot={mia} />);
    await expandTaskList();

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
    installApi({ connections: [connection()] });
    render(<BotChannelsPage bot={mia} />);
    await expandTaskList();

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
    installApi({ connections: [connection()] });
    render(<BotChannelsPage bot={mia} />);
    await screen.findByText('@mia_bot');
    await waitFor(() => expect(groupsApi.listGroups).toHaveBeenCalled());
    expect(screen.queryByText('bots.channels.groups.title')).toBeNull();
  });

  it('shows the empty state and the external / shared-memory notes', async () => {
    installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);

    expect(await screen.findByText('bots.channels.empty:{"name":"Mia"}')).toBeTruthy();
    expect(screen.getByText('bots.channels.externalNote:{"name":"Mia"}')).toBeTruthy();
    expect(screen.getByText('bots.channels.sharedMemoryNote:{"name":"Mia"}')).toBeTruthy();
  });

  it('lists only this teammate’s connections with identity and status, and removes after confirmation', async () => {
    const api = installApi({
      connections: [
        connection(),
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

    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('bots.channels.platform.telegram')).toBeTruthy();
    expect(within(rows[0]!).getByText('@mia_bot')).toBeTruthy();
    expect(within(rows[0]!).getByText(/bots\.channels\.status\.connected/)).toBeTruthy();
    expect(within(rows[1]!).getByText('bots.channels.platform.lark')).toBeTruthy();
    expect(within(rows[1]!).getByText('cli_a1b2••••e5f6')).toBeTruthy();
    expect(within(rows[1]!).getByText(/bots\.channels\.status\.error · app secret rejected/)).toBeTruthy();

    fireEvent.click(within(rows[0]!).getByRole('button', { name: /bots\.channels\.removeAria/ }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith({ id: 'a1b2c3d4e5f6' }));
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'bots.channels.removeConfirm.description:{"name":"Mia"}' }),
    );
    expect(await screen.findByText('bots.channels.empty:{"name":"Mia"}')).toBeTruthy();
  });

  it('adds a Telegram bot from its token and owner id', async () => {
    const api = installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel'), {
      target: { value: 'not a token' },
    });
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.ownerLabel'), {
      target: { value: '4242' },
    });
    fireEvent.click(submit);
    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      'bots.channels.add.errors.invalidToken',
    );
    expect(api.add).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel'), {
      target: { value: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ' },
    });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(api.add).toHaveBeenCalledWith({
        botId: 'bot-1',
        channel: 'telegram',
        token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        ownerUserId: '4242',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(await screen.findByRole('list')).getAllByRole('listitem')).toHaveLength(1);
  });

  it('offers the bot already set up in Cindy first, and moves it without asking for credentials', async () => {
    const api = Object.assign(installApi({ connections: [] }), {
      listAdoptable: vi.fn(async () => ({ bots: [{ channel: 'telegram', identity: '@mia_bot' }] })),
      adopt: vi.fn(async () => ({ connections: [connection()], connection: connection() })),
    });
    render(<BotChannelsPage bot={mia} />);

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    const existing = await within(dialog).findByRole('radio', { name: /bots\.channels\.add\.source\.existing/ });
    expect(existing.getAttribute('aria-checked')).toBe('true');
    expect(existing.textContent).toContain('@mia_bot');
    expect(within(dialog).queryByLabelText('bots.channels.add.telegram.tokenLabel')).toBeNull();

    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.add.source.manual' }));
    expect(within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel')).toBeTruthy();
    fireEvent.click(existing);
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    await waitFor(() => expect(api.adopt).toHaveBeenCalledWith({ botId: 'bot-1', channel: 'telegram' }));
    expect(api.add).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('switches Feishu to QR authorization and explains a connection failure in place', async () => {
    const api = installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /bots\.channels\.platform\.feishu/ }));
    expect(within(dialog).queryByLabelText('bots.channels.add.feishu.appIdLabel')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    await waitFor(() =>
      expect(api.feishuRegistrationBegin).toHaveBeenCalledWith({ botId: 'bot-1', service: 'feishu' }),
    );

    act(() => api.emitRegistration({ status: 'error', runId: 7, error: 'CONNECT_FAILED: invalid app secret' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      'CONNECT_FAILED: invalid app secret',
    );
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('reserves bleed padding and suppresses horizontal overflow in the Feishu dialog scroller', async () => {
    installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /bots\.channels\.platform\.feishu/ }));

    const beginButton = within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' });
    const scroller = beginButton.closest('.overflow-y-auto');
    expect(scroller).toBeTruthy();
    expect(scroller?.classList.contains('overflow-x-hidden')).toBe(true);
    expect(scroller?.classList.contains('px-1')).toBe(true);
    expect(scroller?.classList.contains('pb-1')).toBe(true);
    expect(scroller?.classList.contains('pt-1')).toBe(true);
    expect(scroller?.classList.contains('-mx-1')).toBe(true);
    expect(scroller?.classList.contains('-mb-1')).toBe(true);
  });

  it('keeps a timed-out Telegram bot in the form and connects on the next try without re-entering it', async () => {
    const api = installApi({ connections: [] });
    api.add.mockRejectedValueOnce(
      new Error("Error invoking remote method 'botImConnection:add': Error: [PRECONDITION_FAILED] CONNECT_FAILED: timeout"),
    );
    render(<BotChannelsPage bot={mia} />);

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    const tokenInput = within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel') as HTMLInputElement;
    const ownerInput = within(dialog).getByLabelText('bots.channels.add.telegram.ownerLabel') as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ' } });
    fireEvent.change(ownerInput, { target: { value: '4242' } });
    const submit = within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' });
    fireEvent.click(submit);

    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      'bots.channels.add.errors.connectTimedOut',
    );
    expect(tokenInput.value).toBe('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    expect(ownerInput.value).toBe('4242');

    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const input = { botId: 'bot-1', channel: 'telegram', token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' };
    expect(api.add.mock.calls).toEqual([[input], [input]]);
    expect(within(await screen.findByRole('list')).getAllByRole('listitem')).toHaveLength(1);
  });

  it('authorizes a new Lark bot by QR and closes after the connection is created', async () => {
    const api = installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.feishuBot.services.lark' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    await waitFor(() =>
      expect(api.feishuRegistrationBegin).toHaveBeenCalledWith({ botId: 'bot-1', service: 'lark' }),
    );

    act(() => api.emitRegistration({ status: 'success', runId: 7 }));
    await waitFor(() => expect(api.list.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows QR authorization only for a new Feishu bot and preserves existing-bot adoption', async () => {
    const api = Object.assign(installApi({ connections: [] }), {
      listAdoptable: vi.fn(async () => ({ bots: [{ channel: 'feishu', identity: 'cli_existing' }] })),
      adopt: vi.fn(async () => ({ connections: [connection({ channel: 'feishu' })], connection: connection({ channel: 'feishu' }) })),
    });
    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));
    const existing = await within(dialog).findByRole('radio', { name: /bots\.channels\.add\.source\.existing/ });
    expect(within(dialog).queryByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeNull();
    fireEvent.click(
      within(dialog).getByRole('radio', { name: 'bots.channels.add.source.manualFeishu' }),
    );
    expect(within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
    expect(within(dialog).queryByLabelText('bots.channels.add.feishu.appSecretLabel')).toBeNull();
    fireEvent.click(existing);
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    await waitFor(() => expect(api.adopt).toHaveBeenCalledWith({ botId: 'bot-1', channel: 'feishu' }));
    expect(api.add).not.toHaveBeenCalled();
  });

  it('tells the user when the same bot is already connected on this computer', async () => {
    const api = installApi({ connections: [] });
    api.add.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'botImConnection:add': Error: [PRECONDITION_FAILED] TOKEN_IN_USE: already connected",
      ),
    );
    render(<BotChannelsPage bot={mia} />);

    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel'), {
      target: { value: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ' },
    });
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.ownerLabel'), {
      target: { value: '4242' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      'bots.channels.add.errors.conflict',
    );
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
    expect(await screen.findByText('bots.channels.platform.telegram')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /bots\.channels\.removeAria/ }));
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
    await expandTaskList();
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

  it('asks for credentials only on the other computer', async () => {
    const api = remoteApi();
    renderRemote(api);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('bots.channels.add.telegram.tokenLabel')).toBeNull();
    expect(within(dialog).getByText(/bots\.remoteSettings\.finishOnHost:.*Studio/)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));
    expect(within(dialog).queryByLabelText('bots.channels.add.feishu.appIdLabel')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeNull();
    expect((within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.add).not.toHaveBeenCalled();
  });

  it('still moves the personal bot that is already set up there, without any credential', async () => {
    const api = remoteApi({
      listAdoptable: vi.fn(async () => ({ bots: [{ channel: 'telegram', identity: '@mia_bot' }] })),
      adopt: vi.fn(async () => ({ connections: [connection()], connection: connection() })),
    });
    renderRemote(api);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('radio', { name: /bots\.channels\.add\.source\.existing/ });
    expect(within(dialog).queryByRole('radio', { name: 'bots.channels.add.source.manual' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    await waitFor(() => expect(api.adopt).toHaveBeenCalledWith({ botId: 'bot-1', channel: 'telegram' }));
    expect(api.add).not.toHaveBeenCalled();
  });

  it('shows the official X assignment of the other computer and changes it there, with sign-in left to that computer', async () => {
    const x = {
      get: vi.fn(async () => ({ available: true, enabled: true, connected: true, companionBotId: null as string | null })),
      setCompanion: vi.fn(async () => ({ companionBotId: 'bot-1' })),
    };
    renderRemote(remoteApi(), { x });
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
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.bind' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(x.setCompanion).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'bots.channels.officialX.bind' }) as HTMLButtonElement).disabled).toBe(false);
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
  await waitFor(() => expect(groupsApi.listGroups).toHaveBeenCalled());
  if (existingGroup) expect(await screen.findByText('Old group')).toBeTruthy();
  else expect(screen.queryByText('bots.channels.groups.title')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.edit.button' }));
  const dialog = await screen.findByRole('dialog');
  expect((within(dialog).getByLabelText('bots.channels.add.imessage.passwordLabel') as HTMLInputElement).value).toBe('');
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.listenPortLabel'), { target: { value: '18748' } });
  fireEvent.change(within(dialog).getByLabelText('bots.channels.add.imessage.chatGuidsLabel'), { target: { value: 'any;-;owner@example.test, any;+;new-group' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.edit.save' }));
  await waitFor(() => expect(updateIMessageConfig).toHaveBeenCalledWith({ id: payload.connections[0].id,
    config: expect.objectContaining({ listenPort: 18748, password: '', serverUrl: 'http://127.0.0.1:1234' }) }));
  expect(api.add).not.toHaveBeenCalled();
  expect(api.remove).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('New group')).toBeTruthy();
  expect(screen.queryByText('Old group')).toBeNull();
  expect(screen.getByRole('radio', { name: 'bots.channels.groups.mode.always' })).toBeTruthy();
});
