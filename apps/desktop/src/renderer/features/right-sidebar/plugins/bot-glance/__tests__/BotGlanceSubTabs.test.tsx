// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { localBotSettingsTarget } from '@/features/bots/localBotSettingsTarget';
import type { BotSettingsTarget } from '@/features/bots/botSettingsTarget';
import type { BotImConnectionView, BotImPluginConnectionView } from '../../../../../../shared/botImConnection';
import { BotPanelChannelsTab } from '../BotGlanceSubTabs';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const icon = 'data:image/png;base64,aWNvbg==';
const connection: BotImPluginConnectionView = {
  id: '111111111111',
  botId: 'bot-1',
  pluginId: '_root__test-chat',
  name: 'Saved platform name',
  availability: 'enabled',
  status: { kind: 'connecting', detail: 'Waiting for a connection' },
};

function installConnections(availability: BotImPluginConnectionView['availability'] = 'enabled') {
  const im = {
    list: async () => ({
      connections: [],
      pluginConnections: [{ ...connection, availability }, { ...connection, botId: 'bot-2', name: 'Another connection' }],
    }),
    onChanged: () => () => undefined,
  };
  vi.stubGlobal('electronAPI', {
    botImConnection: im,
    ghosts: {
      listSync: () => ({ ghosts: availability === 'uninstalled' ? [] : [{
        instanceKey: connection.pluginId, enabled: availability === 'enabled', iconDataUrl: icon,
        manifest: { id: 'test-chat', name: 'Installed plugin', imEntranceMetadata: { name: 'Installed platform name' } },
      }] }),
      onChanged: () => () => undefined,
    },
  });
  return im;
}

afterEach(() => {
  cleanup();
  __resetInstalledGhostsStoreForTest();
  vi.unstubAllGlobals();
});

it('shows a local plugin connection as the only platform, with its installed name, icon and status', async () => {
  installConnections();
  const onOpenSettings = vi.fn();
  const { container } = render(<BotPanelChannelsTab botId="bot-1" botName="Mia" onOpenSettings={onOpenSettings} />);
  expect(await screen.findByText('Installed platform name')).toBeTruthy();
  expect(screen.getByText('bots.channels.status.connecting')).toBeTruthy();
  expect(screen.getByText('Waiting for a connection')).toBeTruthy();
  expect(container.querySelector('img')?.getAttribute('src')).toBe(icon);
  expect(screen.queryByText('bots.workspace.channelsEmptyTitle')).toBeNull();
  expect(screen.queryByText('Another connection')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.workspace.manage' }));
  expect(onOpenSettings).toHaveBeenCalledOnce();
});

it.each(['disabled', 'uninstalled'] as const)('shows %s availability instead of a plugin status', async (availability) => {
  installConnections(availability);
  render(<BotPanelChannelsTab botId="bot-1" botName="Mia" onOpenSettings={vi.fn()} />);
  expect(await screen.findByText(`bots.channels.plugin.${availability}`)).toBeTruthy();
  expect(screen.getByText(availability === 'disabled' ? 'Installed platform name' : connection.name)).toBeTruthy();
  expect(screen.queryByText('Waiting for a connection')).toBeNull();
});

it('keeps plugin connections out of the remote companion view', async () => {
  installConnections();
  const target = { ...localBotSettingsTarget, kind: 'remote' as const };
  render(<BotPanelChannelsTab botId="bot-1" botName="Mia" onOpenSettings={vi.fn()} target={target} />);
  expect(await screen.findByText('bots.workspace.channelsEmptyTitle')).toBeTruthy();
  expect(screen.queryByText('Installed platform name')).toBeNull();
});

it('reports a failed read of the other computer’s channels instead of saying none are connected, and retries', async () => {
  installConnections();
  const remoteConnection: BotImConnectionView = {
    id: 'remote-tg',
    botId: 'bot-1',
    channel: 'telegram',
    createdAt: 1,
    botContextId: null,
    status: { kind: 'connected', appId: '111' },
    identity: { username: 'mia_bot', ownerUserId: '42' },
  };
  const list = vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ connections: [remoteConnection] });
  const target = {
    ...localBotSettingsTarget,
    kind: 'remote' as const,
    deviceId: 'mac',
    deviceName: 'Studio',
    channels: { im: { list, onChanged: () => () => undefined }, canEnterCredentials: false, wechat: null, x: null },
  } as unknown as BotSettingsTarget;
  render(<BotPanelChannelsTab botId="bot-1" botName="Mia" onOpenSettings={vi.fn()} target={target} />);
  expect(await screen.findByText('bots.remoteSettings.loadFailed')).toBeTruthy();
  expect(screen.queryByText('bots.workspace.channelsEmptyTitle')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
  expect(await screen.findByText('bots.channels.platform.telegram')).toBeTruthy();
  expect(screen.queryByText('bots.remoteSettings.loadFailed')).toBeNull();
  expect(list).toHaveBeenCalledTimes(2);
});

it('shows official Feishu channel sessions when no self-hosted connection exists and opens on click', async () => {
  vi.stubGlobal('electronAPI', {
    botImConnection: {
      list: async () => ({ connections: [], pluginConnections: [] }),
      onChanged: () => () => undefined,
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: () => () => undefined,
    },
  });
  const onSelectTask = vi.fn();
  const channelTasks = [
    {
      session: {
        id: 'official-feishu-1',
        title: '飞书 · 企业版测试群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 8, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
  ] as unknown as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem[];
  render(
    <BotPanelChannelsTab
      botId="bot-1"
      botName="Cindy"
      channelTasks={channelTasks}
      onSelectTask={onSelectTask}
      onOpenSettings={vi.fn()}
    />,
  );
  expect(await screen.findByText('飞书 · 企业版测试群')).toBeTruthy();
  expect(screen.queryByText('bots.workspace.channelsEmptyTitle')).toBeNull();
  expect(screen.getByTestId('bot-glance-channel-group-feishu')).toBeTruthy();
  fireEvent.click(screen.getByTestId('bot-glance-channel-session'));
  expect(onSelectTask).toHaveBeenCalledWith('official-feishu-1', null);
});

it('shows official TapTap sessions under the TapTap name while a plugin connection is still loading its lanes', async () => {
  const im = installConnections();
  Object.assign(im, { listLanes: () => new Promise(() => undefined), resetLane: vi.fn() });
  const channelTasks = (['taptap', 'test-chat'] as const).map((channel) => ({
    session: {
      id: `official-${channel}-1`,
      title: `${channel} session`,
      status: 'active',
      source: 'bot',
      companion: { id: 'bot-1', role: 'channel', channel },
    },
    bucket: null,
    status: null,
    inboxSection: null,
    attention: null,
    unreadDone: false,
    isRunning: false,
    automatic: false,
    activityAt: Date.UTC(2026, 11, 31, 8, 0),
    workingPhase: null,
    compactDetail: null,
    startedAtMs: null,
  })) as unknown as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem[];
  render(
    <ConfirmDialogProvider>
      <BotPanelChannelsTab
        botId="bot-1"
        botName="Cindy"
        channelTasks={channelTasks}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    </ConfirmDialogProvider>,
  );
  expect(await screen.findByText('taptap session')).toBeTruthy();
  expect(screen.getByTestId('bot-glance-channel-group-taptap').textContent).toContain('settings.imBot.apps.taptap');
  expect(screen.queryByText('test-chat session')).toBeNull();
});

it('deduplicates self-hosted connection lanes while keeping official channel sessions visible', async () => {
  const selfHostedConnection: BotImConnectionView = {
    id: 'conn-feishu',
    botId: 'bot-1',
    channel: 'feishu',
    service: 'feishu',
    createdAt: 1,
    botContextId: 'cli_fixture',
    status: { kind: 'connected', appId: 'cli_fixture' },
    identity: { username: null, ownerUserId: 'ou_1' },
  };
  vi.stubGlobal('electronAPI', {
    botImConnection: {
      list: async () => ({ connections: [selfHostedConnection], pluginConnections: [] }),
      listLanes: async () => ({
        connectionId: 'conn-feishu',
        lanes: [
          {
            sessionId: 'self-hosted-lane',
            kind: 'group',
            chatId: 'oc_self',
            threadId: null,
            name: '自建测试群',
            state: 'idle',
            lastActivityAt: Date.UTC(2026, 11, 27, 7, 0),
            contextMessageCount: 3,
          },
        ],
      }),
      resetLane: vi.fn(),
      onChanged: () => () => undefined,
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: () => () => undefined,
    },
  });
  const channelTasks = [
    {
      session: {
        id: 'self-hosted-lane',
        title: '自建测试群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 7, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
    {
      session: {
        id: 'official-feishu-2',
        title: '官方企业版测试群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 8, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
  ] as unknown as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem[];
  render(
    <ConfirmDialogProvider>
      <BotPanelChannelsTab
        botId="bot-1"
        botName="Cindy"
        channelTasks={channelTasks}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    </ConfirmDialogProvider>,
  );
  expect(await screen.findByText('官方企业版测试群')).toBeTruthy();
  expect(screen.getAllByTestId('bot-glance-channel-session')).toHaveLength(1);
});

it('keeps archived connection lanes hidden from the fallback channel card', async () => {
  const selfHostedConnection: BotImConnectionView = {
    id: 'conn-feishu',
    botId: 'bot-1',
    channel: 'feishu',
    service: 'feishu',
    createdAt: 1,
    botContextId: 'cli_fixture',
    status: { kind: 'connected', appId: 'cli_fixture' },
    identity: { username: null, ownerUserId: 'ou_1' },
    archivedTaskRows: { 'archived-self-lane': Date.UTC(2026, 11, 27, 7, 30) },
  };
  vi.stubGlobal('electronAPI', {
    botImConnection: {
      list: async () => ({ connections: [selfHostedConnection], pluginConnections: [] }),
      listLanes: async () => ({
        connectionId: 'conn-feishu',
        lanes: [],
      }),
      resetLane: vi.fn(),
      onChanged: () => () => undefined,
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: () => () => undefined,
    },
  });
  const channelTasks = [
    {
      session: {
        id: 'archived-self-lane',
        title: '已归档自建群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 7, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
    {
      session: {
        id: 'official-feishu-3',
        title: '官方测试群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 8, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
  ] as unknown as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem[];
  render(
    <ConfirmDialogProvider>
      <BotPanelChannelsTab
        botId="bot-1"
        botName="Cindy"
        channelTasks={channelTasks}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    </ConfirmDialogProvider>,
  );
  expect(await screen.findByText('官方测试群')).toBeTruthy();
  expect(screen.queryByText('已归档自建群')).toBeNull();
  expect(screen.getAllByTestId('bot-glance-channel-session')).toHaveLength(1);
});

it('preserves covered lane IDs without duplicating into the fallback card when a later lane refresh fails', async () => {
  const selfHostedConnection: BotImConnectionView = {
    id: 'conn-feishu',
    botId: 'bot-1',
    channel: 'feishu',
    service: 'feishu',
    createdAt: 1,
    botContextId: 'cli_fixture',
    status: { kind: 'connected', appId: 'cli_fixture' },
    identity: { username: null, ownerUserId: 'ou_1' },
  };
  let refreshCalls = 0;
  const listLanes = vi.fn(async () => {
    refreshCalls += 1;
    if (refreshCalls === 1) {
      return {
        connectionId: 'conn-feishu',
        lanes: [
          {
            sessionId: 'self-hosted-lane',
            kind: 'group' as const,
            chatId: 'oc_self',
            threadId: null,
            name: '自建测试群',
            state: 'idle' as const,
            lastActivityAt: Date.UTC(2026, 11, 27, 7, 0),
            contextMessageCount: 3,
          },
        ],
      };
    }
    throw new Error('transient refresh error');
  });
  vi.stubGlobal('electronAPI', {
    botImConnection: {
      list: async () => ({ connections: [selfHostedConnection], pluginConnections: [] }),
      listLanes,
      resetLane: vi.fn(),
      onChanged: () => () => undefined,
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: () => () => undefined,
    },
  });
  const channelTasks = [
    {
      session: {
        id: 'self-hosted-lane',
        title: '自建测试群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 7, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
    {
      session: {
        id: 'official-feishu-4',
        title: '官方测试群',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'feishu' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 8, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
  ] as unknown as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem[];
  render(
    <ConfirmDialogProvider>
      <BotPanelChannelsTab
        botId="bot-1"
        botName="Cindy"
        channelTasks={channelTasks}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    </ConfirmDialogProvider>,
  );
  expect(await screen.findByText('官方测试群')).toBeTruthy();
  expect(screen.getAllByTestId('bot-glance-channel-session')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'bots.channels.lanes.collapse' }));
  fireEvent.click(screen.getByRole('button', { name: 'bots.channels.lanes.expand' }));
  expect(await screen.findByText('bots.channels.lanes.loadFailed')).toBeTruthy();
  expect(listLanes).toHaveBeenCalledTimes(2);
  expect(screen.getAllByTestId('bot-glance-channel-session')).toHaveLength(1);
  expect(screen.getAllByText('自建测试群')).toHaveLength(1);
});

it('drops removed plugin connections from the covered-ID cache while mounted', async () => {
  const listeners: Array<(payload: { connections: BotImConnectionView[]; pluginConnections?: BotImPluginConnectionView[] }) => void> = [];
  vi.stubGlobal('electronAPI', {
    botImConnection: {
      list: async () => ({ connections: [], pluginConnections: [connection] }),
      listLanes: async () => ({
        connectionId: connection.id,
        lanes: [
          {
            sessionId: 'plugin-lane-1',
            kind: 'group',
            chatId: 'room-1',
            threadId: null,
            name: '插件群聊',
            state: 'idle',
            lastActivityAt: Date.UTC(2026, 11, 27, 8, 0),
            contextMessageCount: 2,
          },
        ],
      }),
      resetLane: vi.fn(),
      onChanged: (listener: (payload: { connections: BotImConnectionView[]; pluginConnections?: BotImPluginConnectionView[] }) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
    },
    ghosts: {
      listSync: () => ({
        ghosts: [{
          instanceKey: connection.pluginId,
          enabled: true,
          iconDataUrl: icon,
          manifest: { id: 'test-chat', name: 'Installed plugin', imEntranceMetadata: { name: 'Installed platform name' } },
        }],
      }),
      onChanged: () => () => undefined,
    },
  });
  const channelTasks = [
    {
      session: {
        id: 'plugin-lane-1',
        title: '插件群聊',
        status: 'active',
        source: 'bot',
        companion: { id: 'bot-1', role: 'channel', channel: 'test-chat' },
      },
      bucket: null,
      status: null,
      inboxSection: null,
      attention: null,
      unreadDone: false,
      isRunning: false,
      automatic: false,
      activityAt: Date.UTC(2026, 11, 27, 8, 0),
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    },
  ] as unknown as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem[];
  render(
    <ConfirmDialogProvider>
      <BotPanelChannelsTab
        botId="bot-1"
        botName="Cindy"
        channelTasks={channelTasks}
        onSelectTask={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    </ConfirmDialogProvider>,
  );
  expect(await screen.findByText('Installed platform name')).toBeTruthy();
  expect(await screen.findByText('插件群聊')).toBeTruthy();
  expect(screen.queryByTestId('bot-glance-channel-session')).toBeNull();
  act(() => {
    for (const listener of listeners) listener({ connections: [], pluginConnections: [] });
  });
  expect(await screen.findByTestId('bot-glance-channel-session')).toBeTruthy();
  expect(screen.getByText('插件群聊')).toBeTruthy();
});
