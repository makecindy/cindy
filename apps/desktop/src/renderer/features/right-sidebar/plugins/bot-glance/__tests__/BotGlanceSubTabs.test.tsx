// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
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
