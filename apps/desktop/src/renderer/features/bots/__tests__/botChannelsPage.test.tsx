// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';

import type {
  BotImAdoptablePersonalBotsPayload,
  BotImConnectionListPayload,
  BotImConnectionView,
  BotImPluginConnectionView,
} from '../../../../shared/botImConnection';
import { BOT_SETTINGS_OPS, type BotSettingsOp } from '../../../../shared/botRemoteSettings';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { BotProfile } from '../botStore';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  navigate: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('qrcode', () => ({ toDataURL: vi.fn(async () => 'data:image/png;base64,qr') }));

vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useInRouterContext: () => true }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { exists: () => true },
  }),
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: () => <button type="button" data-testid="model-trigger">model</button>,
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useModelPickerAgents: () => [],
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: null }),
}));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({ config: { version: 1, routes: [] } }),
  previewModelGroup: vi.fn(async () => null),
}));
vi.mock('@/components/settings/useSettingsPluginEngines', () => ({
  useSettingsPluginEngines: () => ({ engines: [], hasSources: false, readCatalogue: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

import { BotChannelsPage } from '../BotChannelsPage';
import { BotImConnectionDialog } from '../BotImConnectionDialog';
import type { BotImConnectionApi } from '../botImConnectionClient';
import { BotSettingsTargetContext, type BotSettingsTarget } from '../botSettingsTarget';
import { localBotSettingsTarget } from '../localBotSettingsTarget';
import { createRemoteBotSettingsTarget } from '../remoteBotSettingsTarget';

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
  const feishuListeners = new Set<
    (status: { status: string; runId?: number; error?: string }) => void
  >();
  const wecomListeners = new Set<
    (status: { status: string; runId?: number; error?: string }) => void
  >();
  const api = {
    list: vi.fn(async () => payload),
    add: vi.fn(async () => ({
      connections: [...payload.connections, connection({ id: 'ffffffffffff', botContextId: '222' })],
      connection: connection({ id: 'ffffffffffff', botContextId: '222' }),
    })),
    remove: vi.fn(async () => ({ connections: [], archivedSessionIds: ['lane-1'] })),
    listAdoptable: vi.fn(async (): Promise<BotImAdoptablePersonalBotsPayload> => ({ bots: [] })),
    adopt: vi.fn(),
    feishuRegistrationBegin: vi.fn(async () => ({
      ok: true,
      userCode: 'CODE-123',
      verificationUrl: 'https://example.test/authorize',
      expiresIn: 60,
      runId: 7,
    })),
    feishuRegistrationCancel: vi.fn(async () => ({ ok: true })),
    onFeishuRegistrationStatus: vi.fn(
      (listener: (status: { status: string; runId?: number; error?: string }) => void) => {
        feishuListeners.add(listener);
        return () => feishuListeners.delete(listener);
      },
    ),
    wecomRegistrationBegin: vi.fn(async () => ({
      ok: true,
      verificationUrl: 'https://example.test/wecom',
      qrPageUrl: 'https://example.test/wecom-qr',
      expiresIn: 60,
      runId: 9,
    })),
    wecomRegistrationCancel: vi.fn(async () => ({ ok: true })),
    onWecomRegistrationStatus: vi.fn(
      (listener: (status: { status: string; runId?: number; error?: string }) => void) => {
        wecomListeners.add(listener);
        return () => wecomListeners.delete(listener);
      },
    ),
    onChanged: vi.fn(() => () => undefined),
    ...groupsApi,
    ...lanesApi,
    emitFeishuRegistration(status: { status: string; runId?: number; error?: string }) {
      for (const listener of feishuListeners) listener(status);
    },
    emitWecomRegistration(status: { status: string; runId?: number; error?: string }) {
      for (const listener of wecomListeners) listener(status);
    },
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
    await expandDialogTaskList();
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

  it('lets the owner manage per-group settings and reply trigger via unified ImChatSettingsCard in the connection dialog', async () => {
    let activation: 'mention' | 'always' = 'mention';
    const chatList = () => ({
      channel: 'telegram' as const,
      connected: true,
      source: 'local' as const,
      listError: null,
      chats: [
        { chatId: '@dm', kind: 'dm' as const, name: null, avatarUrl: null, project: null, route: null, permissionMode: null, members: false, membersPaused: false, memberLimit: 10 },
        { chatId: '-1001', kind: 'group' as const, name: 'Hulu Report', avatarUrl: null, project: null, route: null, permissionMode: null, members: false, memberPermission: 'default' as const, groupActivation: activation, membersPaused: false, memberLimit: 10 },
      ],
      projects: [],
      channelProject: null,
      companionDefaults: { botId: mia.id, name: mia.name, route: null, permissionMode: 'auto' as const },
    });
    const imChatSettingsList = vi.fn(async () => chatList());
    const imChatSettingsSet = vi.fn(async (_ch: string, _chatId: string, patch: { groupActivation?: 'mention' | 'always' }) => {
      if (patch.groupActivation) activation = patch.groupActivation;
      return chatList().chats[1]!;
    });
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    Object.assign(window.electronAPI, {
      maker: {
        imChatSettingsList,
        imChatSettingsSet,
        imChatSettingsResumeMembers: vi.fn(),
        imDefaultSettingsGet: vi.fn(async () => null),
      },
    });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);

    expect(await screen.findByText('Hulu Report')).toBeTruthy();
    expect(imChatSettingsList).toHaveBeenCalledWith('telegram', { refresh: false, connectionId: 'a1b2c3d4e5f6' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.imBot.chats.expandAria:{"name":"Hulu Report"}' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'settings.imBot.chats.groupActivation.always' }));
    await waitFor(() =>
      expect(imChatSettingsSet).toHaveBeenCalledWith(
        'telegram',
        '-1001',
        { groupActivation: 'always' },
        'Hulu Report',
        'a1b2c3d4e5f6',
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('radio', { name: 'settings.imBot.chats.groupActivation.always' }).getAttribute('aria-checked'),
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
      expect.objectContaining({
        layer: 'modal-nested',
        description: 'bots.channels.lanes.resetConfirm.description:{"name":"Mia"}',
      }),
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
        expect.objectContaining({
          layer: 'modal-nested',
          description: 'bots.channels.lanes.resetConfirm.ownerDescription:{"name":"Mia"}',
        }),
      ),
    );
    expect(lanesApi.resetLane).not.toHaveBeenCalled();
    expect(screen.getByText('bots.channels.lanes.empty:{"name":"Mia"}')).toBeTruthy();
  });

  it('shows the DM row and empty local group hint when the bot has not seen any group yet', async () => {
    const imChatSettingsList = vi.fn(async () => ({
      channel: 'telegram' as const,
      connected: true,
      source: 'local' as const,
      listError: null,
      chats: [
        { chatId: '@dm', kind: 'dm' as const, name: null, avatarUrl: null, project: null, route: null, permissionMode: null, members: false, membersPaused: false, memberLimit: 10 },
      ],
      projects: [],
      channelProject: null,
      companionDefaults: { botId: mia.id, name: mia.name, route: null, permissionMode: 'auto' as const },
    }));
    const tgConn = connection();
    const api = installApi({ connections: [tgConn] });
    Object.assign(window.electronAPI, {
      maker: {
        imChatSettingsList,
        imChatSettingsSet: vi.fn(),
        imChatSettingsResumeMembers: vi.fn(),
        imDefaultSettingsGet: vi.fn(async () => null),
      },
    });
    render(<BotImConnectionDialog connection={tgConn} api={api} botName={mia.name} open />);
    await waitFor(() => expect(imChatSettingsList).toHaveBeenCalledWith('telegram', { refresh: false, connectionId: 'a1b2c3d4e5f6' }));
    expect(await screen.findByText('settings.imBot.chats.dm.name')).toBeTruthy();
    expect(screen.getByText('settings.imBot.chats.emptyLocal')).toBeTruthy();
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
      expect.objectContaining({
        layer: 'modal-nested',
        description: 'bots.channels.removeConfirm.description:{"name":"Mia"}',
      }),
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

  it('keeps the remote connection on cancel and presents a failed removal above its settings', async () => {
    const api = remoteApi();
    const own = renderRemote(api);
    await openConnectionDetail('telegram');
    const remove = await screen.findByRole('button', { name: /bots\.channels\.removeAria/ });
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(remove);
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(api.remove).not.toHaveBeenCalled();
    api.remove.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(remove);
    await waitFor(() => expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'bots.channels.removeConfirm.failed',
      layer: 'modal-nested',
      showCancel: false,
    })));
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(own.remove).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: /bots\.channels\.removeAria/ }).hasAttribute('disabled')).toBe(false));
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

describe('BotChannelsPage when the other computer cannot be read', () => {
  const X = 'settings.tina.prefs.providerX';
  const failed = 'bots.remoteSettings.loadFailed';
  const withoutShared = BOT_SETTINGS_OPS.filter((op) => !/^channels\.(x|wechat)\./.test(op));
  const connected: Record<string, unknown> = {
    'channels.im.list': { connections: [connection()] },
    'channels.x.get': { available: true, visible: true, enabled: true, connected: true, companionBotId: null },
    'channels.wechat.get': {
      state: { phase: 'connected', bound: true, queuedTasks: 0 },
      channelSettings: { companionBotId: null },
    },
  };
  function renderTarget(ops: readonly BotSettingsOp[] = BOT_SETTINGS_OPS) {
    const link = { values: null as Record<string, unknown> | null };
    const invoke = async (_device: string, _channel: string, [request]: [{ input: { op: string } }]) => {
      if (!link.values) throw createIpcError('DEVICE_LINK_NOT_CONNECTED', 'offline');
      return { result: { ok: true, value: link.values[request.input.op] ?? null }, effects: [] };
    };
    Object.assign(window, { electronAPI: {
      deviceLink: { invoke },
      maker: { imDefaultSettingsGet: async () => ({ agentKind: 'codex', agents: {} }) },
    } });
    const { target } = createRemoteBotSettingsTarget({
      deviceId: 'mac', deviceName: 'Studio', botId: 'bot-1', ops: new Set(ops), online: () => true,
    });
    return { link, show: () => render(
      <BotSettingsTargetContext.Provider value={target}><BotChannelsPage bot={mia} /></BotSettingsTargetContext.Provider>,
    ) };
  }

  it('shows one failure instead of a disconnected state, and one retry restores every platform', async () => {
    const { link, show } = renderTarget();
    show();
    expect(await screen.findByText(failed)).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByText('settings.wechatBot.status.disconnected')).toBeNull();

    link.values = connected;
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    expect(await screen.findByText('bots.channels.platform.telegram')).toBeTruthy();
    expect(await screen.findByLabelText(X)).toBeTruthy();
    expect(await screen.findByText('settings.wechatBot.status.connected')).toBeTruthy();
    expect(screen.queryByText(failed)).toBeNull();
  });

  it('does not say nothing is connected when a computer without X or WeChat cannot be read', async () => {
    renderTarget(withoutShared).show();
    expect(await screen.findByText(failed)).toBeTruthy();
    expect(screen.queryByText('bots.channels.emptyTitle')).toBeNull();
  });

  it('still shows the real empty and disconnected states after a successful read', async () => {
    const empty = {
      'channels.im.list': { connections: [] },
      'channels.x.get': { available: false, visible: false, enabled: false, connected: false, companionBotId: null },
      'channels.wechat.get': {
        state: { phase: 'disconnected', bound: false, queuedTasks: 0 },
        channelSettings: { companionBotId: null },
      },
    };
    const older = renderTarget(withoutShared);
    older.link.values = empty;
    older.show();
    expect(await screen.findByText('bots.channels.emptyTitle')).toBeTruthy();
    expect(screen.queryByText(failed)).toBeNull();
    cleanup();

    const current = renderTarget();
    current.link.values = empty;
    current.show();
    expect(await screen.findByText('settings.wechatBot.status.disconnected')).toBeTruthy();
    expect(screen.queryByText(failed)).toBeNull();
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

  it('lists the handed-over official WeCom (organization) bot under WeCom with the linked member', async () => {
    installApi({ connections: [] });
    Object.assign(window.electronAPI, {
      hookControl: {
        get: vi.fn(async () => ({
          hook: {
            enabled: false,
            wecom: {
              enabled: true,
              status: 'connected',
              companionBotId: 'bot-1',
              binding: { state: 'confirmed', principalName: null, principalId: 'member-1' },
            },
          },
        })),
        onStatusChanged: vi.fn(() => () => undefined),
      },
    });
    render(<BotChannelsPage bot={mia} />);
    const wecomRow = await screen.findByRole('button', { name: /settings\.imBot\.apps\.wecom/ });
    expect(within(wecomRow).getByText('member-1')).toBeTruthy();
    expect(within(wecomRow).getByText('bots.channels.status.connected')).toBeTruthy();
    fireEvent.click(wecomRow);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot&imApp=wecom');
  });

  it('lists the handed-over official TapTap bot with the linked forum account', async () => {
    installApi({ connections: [] });
    Object.assign(window.electronAPI, {
      hookControl: {
        get: vi.fn(async () => ({
          hook: {
            enabled: false,
            taptap: {
              enabled: true,
              status: 'connected',
              companionBotId: 'bot-1',
              binding: { state: 'confirmed', principalName: '示例玩家', principalId: '20001' },
            },
          },
        })),
        onStatusChanged: vi.fn(() => () => undefined),
      },
    });
    render(<BotChannelsPage bot={mia} />);
    const taptapRow = await screen.findByRole('button', { name: /settings\.imBot\.apps\.taptap/ });
    expect(within(taptapRow).getByText('示例玩家')).toBeTruthy();
    expect(within(taptapRow).getByText('bots.channels.status.connected')).toBeTruthy();
    fireEvent.click(taptapRow);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/settings?tab=im-bot&imApp=taptap');
  });

  it('shows a single Settings redirect card when empty or when older preload APIs are absent', async () => {
    const api = installApi({ connections: [] });
    Object.assign(api, { add: undefined });
    render(<BotChannelsPage bot={mia} />);
    const entry = await screen.findByRole('button', { name: /bots\.channels\.emptyTitle/ });
    expect(screen.queryByRole('button', { name: 'bots.channels.add.button' })).toBeNull();
    fireEvent.click(entry);
    expect(mocks.navigate).toHaveBeenCalledWith('/settings?tab=im-bot');
  });

  it('localizes Telegram transport errors from status.code without leaking raw transport reasons', async () => {
    const api = installApi({ connections: [] });
    Object.assign(api, {
      getPersonalChannel: vi.fn(async ({ channel }: { channel: string }) => ({
        channel,
        companionBotId: channel === 'telegram' ? mia.id : null,
      })),
    });
    Object.assign(window.electronAPI, {
      telegramBot: {
        getStatus: vi.fn(async () => ({
          botUsername: 'mia_bot',
          ownerUserId: '12345',
          status: { kind: 'error', code: 'invalid-token', reason: 'telegram api 401' },
        })),
        onStatusChange: vi.fn(() => () => undefined),
      },
    });
    render(<BotChannelsPage bot={mia} />);
    const row = await screen.findByRole('button', { name: /settings\.imBot\.apps\.telegram/ });
    expect(await within(row).findByText('settings.telegramBot.errorCode.invalid-token')).toBeTruthy();
    expect(within(row).getByText('@mia_bot')).toBeTruthy();
    expect(within(row).queryByText(/telegram api 401/)).toBeNull();
  });
});

it.each([false, true])('edits iMessage settings with a blank password and refreshes unified chat list (existing group: %s)', async existingGroup => {
  const payload = { connections: [connection({ channel: 'imessage' })] };
  let saved = false;
  const chatList = () => ({
    channel: 'imessage' as const,
    connected: true,
    source: 'local' as const,
    listError: null,
    chats: [
      { chatId: '@dm', kind: 'dm' as const, name: null, avatarUrl: null, project: null, route: null, permissionMode: null, members: false, membersPaused: false, memberLimit: 10 },
      ...(saved
        ? [{ chatId: 'any;+;new-group', kind: 'group' as const, name: 'New group', avatarUrl: null, project: null, route: null, permissionMode: null, members: false, memberPermission: 'default' as const, groupActivation: 'mention' as const, membersPaused: false, memberLimit: 10 }]
        : existingGroup
          ? [{ chatId: 'any;+;old-group', kind: 'group' as const, name: 'Old group', avatarUrl: null, project: null, route: null, permissionMode: null, members: false, memberPermission: 'default' as const, groupActivation: 'mention' as const, membersPaused: false, memberLimit: 10 }]
          : []),
    ],
    projects: [],
    channelProject: null,
    companionDefaults: { botId: mia.id, name: mia.name, route: null, permissionMode: 'auto' as const },
  });
  const imChatSettingsList = vi.fn(async () => chatList());
  const api = installApi(payload);
  Object.assign(window.electronAPI, {
    maker: {
      imChatSettingsList,
      imChatSettingsSet: vi.fn(),
      imChatSettingsResumeMembers: vi.fn(),
    },
  });
  const getIMessageConfig = vi.fn(async () => ({ serverUrl: 'http://127.0.0.1:1234', ownerAddress: 'owner@example.test',
    chatGuids: ['any;-;owner@example.test'], listenHost: '127.0.0.1', listenPort: 18747 }));
  const updateIMessageConfig = vi.fn(async () => { saved = true; return payload; });
  Object.assign(api, { getIMessageConfig, updateIMessageConfig });
  render(<BotChannelsPage bot={mia} />);
  await openConnectionDetail('imessage');
  await waitFor(() => expect(imChatSettingsList).toHaveBeenCalledWith('imessage', { refresh: false, connectionId: payload.connections[0].id }));
  if (existingGroup) expect(await screen.findByText('Old group')).toBeTruthy();
  else expect(await screen.findByText('settings.imBot.chats.emptyLocal')).toBeTruthy();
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
  fireEvent.click(screen.getByRole('button', { name: 'settings.imBot.chats.expandAria:{"name":"New group"}' }));
  expect(await screen.findByRole('radio', { name: 'settings.imBot.chats.groupActivation.always' })).toBeTruthy();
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
    name: 'bots.channels.add.button',
  });
  fireEvent.click(addButton);

  const dialog = await screen.findByRole('dialog', {
    name: `bots.channels.add.title:${JSON.stringify({ name: mia.name })}`,
  });
  fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.imessage' }));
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
  expect(screen.queryByRole('button', { name: 'bots.channels.add.button' })).toBeNull();
});

describe('BotChannelsPage multi-platform add dialog', () => {
  it('defaults to creating a new dedicated Feishu/Lark bot via QR even when a personal Feishu bot exists, without overwriting other connections', async () => {
    const otherBotFeishu = connection({
      id: 'feishu-other-1',
      botId: 'bot-2',
      channel: 'feishu',
      service: 'feishu',
      botContextId: 'cli_other123456',
      status: { kind: 'connected', appId: 'cli_other123456' },
      identity: { username: null, ownerUserId: null },
    });
    const createdLark = connection({
      id: 'feishu-mia-1',
      botId: mia.id,
      channel: 'feishu',
      service: 'lark',
      botContextId: 'cli_mia987654321',
      status: { kind: 'connected', appId: 'cli_mia987654321' },
      identity: { username: null, ownerUserId: null },
    });
    const api = installApi({ connections: [otherBotFeishu] });
    api.listAdoptable.mockResolvedValue({
      bots: [{ channel: 'feishu', identity: 'cli_personal1234', service: 'feishu' }],
    });

    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));

    const createOption = await within(dialog).findByRole('radio', {
      name: 'bots.channels.add.source.manualFeishu',
    });
    const existingOption = within(dialog).getByRole('radio', {
      name: /bots\.channels\.add\.source\.existing/,
    });
    expect(createOption.getAttribute('aria-checked')).toBe('true');
    expect(existingOption.getAttribute('aria-checked')).toBe('false');
    expect(within(dialog).queryByRole('button', { name: 'bots.channels.add.confirm' })).toBeNull();

    const scroller = within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' }).closest('.overflow-y-auto');
    expect(scroller?.className).toContain('-mx-1');
    expect(scroller?.className).toContain('px-1');
    expect(scroller?.className).toContain('overflow-x-hidden');

    fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.feishuBot.services.lark' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    await waitFor(() =>
      expect(api.feishuRegistrationBegin).toHaveBeenCalledWith({ botId: mia.id, service: 'lark' }),
    );
    expect(await within(dialog).findByText('CODE-123')).toBeTruthy();

    api.list.mockResolvedValue({ connections: [otherBotFeishu, createdLark] });
    act(() => {
      api.emitFeishuRegistration({ status: 'success', runId: 7 });
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('cli_mia9••••4321')).toBeTruthy();
    expect(api.adopt).not.toHaveBeenCalled();
  });

  it('cancels an active Feishu QR registration when switching platforms or closing the dialog', async () => {
    const api = installApi({ connections: [] });
    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    await within(dialog).findByText('CODE-123');

    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.telegram' }));
    await waitFor(() => expect(api.feishuRegistrationCancel).toHaveBeenCalledWith(7));

    api.feishuRegistrationBegin.mockResolvedValueOnce({
      ok: true,
      userCode: 'CODE-456',
      verificationUrl: 'https://example.test/authorize-2',
      expiresIn: 60,
      runId: 8,
    });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    await within(dialog).findByText('CODE-456');

    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.cancel' }));
    await waitFor(() => expect(api.feishuRegistrationCancel).toHaveBeenCalledWith(8));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('adopts an existing personal Feishu bot only when explicitly selected and handles missing personal bot errors', async () => {
    const adopted = connection({
      id: 'feishu-adopted',
      botId: mia.id,
      channel: 'feishu',
      service: 'feishu',
      botContextId: 'cli_personal1234',
      status: { kind: 'connected', appId: 'cli_personal1234' },
      identity: { username: null, ownerUserId: null },
    });
    const api = installApi({ connections: [] });
    api.listAdoptable.mockResolvedValue({
      bots: [{ channel: 'feishu', identity: 'cli_personal1234', service: 'feishu' }],
    });
    api.adopt.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] PERSONAL_BOT_NOT_CONFIGURED'));
    api.adopt.mockResolvedValueOnce({ connections: [adopted], connection: adopted });

    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.feishu' }));

    const existingOption = await within(dialog).findByRole('radio', {
      name: /bots\.channels\.add\.source\.existing/,
    });
    fireEvent.click(existingOption);
    expect(within(dialog).getByText(`bots.channels.add.source.moveNote:${JSON.stringify({ name: mia.name })}`)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toBe('bots.channels.add.errors.personalBotGone');

    fireEvent.click(existingOption);
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    await waitFor(() => expect(api.adopt).toHaveBeenLastCalledWith({ botId: mia.id, channel: 'feishu' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('cli_pers••••1234')).toBeTruthy();
  });

  it('supports WeCom QR registration with cancellation and manual Bot ID/Secret fallback', async () => {
    const createdWecom = connection({
      id: 'wecom-1',
      botId: mia.id,
      channel: 'wecom',
      botContextId: 'aib_wecom123456',
      status: { kind: 'connected', appId: 'aib_wecom123456' },
      identity: { username: null, ownerUserId: null },
    });
    const api = installApi({ connections: [] });
    api.add.mockResolvedValueOnce({ connections: [createdWecom], connection: createdWecom });

    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.wecom' }));

    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.wecomBot.qr.begin' }));
    await waitFor(() => expect(api.wecomRegistrationBegin).toHaveBeenCalledWith({ botId: mia.id }));
    await within(dialog).findByAltText('settings.wecomBot.qr.qrAlt');

    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.wecomBot.qr.switchToManual' }));
    await waitFor(() => expect(api.wecomRegistrationCancel).toHaveBeenCalledWith(9));

    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.wecom.botIdLabel'), {
      target: { value: 'aib_wecom123456' },
    });
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.wecom.secretLabel'), {
      target: { value: 'wecom-secret' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));

    await waitFor(() =>
      expect(api.add).toHaveBeenCalledWith({
        botId: mia.id,
        channel: 'wecom',
        wecomBotId: 'aib_wecom123456',
        secret: 'wecom-secret',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('adds Telegram with timeout retry preservation and surfaces conflict errors for DingTalk and Discord', async () => {
    const createdTg = connection({
      id: 'tg-new',
      botId: mia.id,
      channel: 'telegram',
      botContextId: '999',
      identity: { username: 'mia_new_bot', ownerUserId: '123456' },
    });
    const api = installApi({ connections: [] });
    api.add
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] CONNECT_FAILED: timeout'))
      .mockResolvedValueOnce({ connections: [createdTg], connection: createdTg })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] APP_IN_USE: already connected'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] TOKEN_IN_USE: already connected'));

    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    let dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel'), {
      target: { value: '123456:abcdefghijklmnopqrstuvwxyz' },
    });
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.telegram.ownerLabel'), {
      target: { value: '123456' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('bots.channels.add.errors.connectTimedOut');
    expect((within(dialog).getByLabelText('bots.channels.add.telegram.tokenLabel') as HTMLInputElement).value).toBe(
      '123456:abcdefghijklmnopqrstuvwxyz',
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('@mia_new_bot')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.channels.add.button' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.dingtalk' }));
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.dingtalk.appKeyLabel'), {
      target: { value: 'ding-key' },
    });
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.dingtalk.appSecretLabel'), {
      target: { value: 'ding-secret' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('bots.channels.add.errors.conflict');

    fireEvent.click(within(dialog).getByRole('radio', { name: 'bots.channels.platform.discord' }));
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.discord.tokenLabel'), {
      target: { value: 'discord.bot.token' },
    });
    fireEvent.change(within(dialog).getByLabelText('bots.channels.add.discord.ownerLabel'), {
      target: { value: '123456789012345678' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'bots.channels.add.confirm' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('bots.channels.add.errors.conflict');
  });

  it('shows only third-party plugin candidates when add API is unavailable', async () => {
    const api = installApi({ connections: [] });
    Object.assign(api, { add: undefined, bindPlugin: vi.fn() });
    installPluginRoster([acmePlugin]);
    render(<BotChannelsPage bot={mia} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.add.button' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('radiogroup', { name: 'bots.channels.add.platformLabel' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Acme Chat' })).toBeTruthy();
  });
});
