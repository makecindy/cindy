// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  retryDeviceList: vi.fn(),
  retryRemoteBotRoster: vi.fn(),
  requestConsent: vi.fn(),
  getTranscript: vi.fn(async () => ({ messages: [] })),
  takeOver: vi.fn(async () => ({ ok: true })),
  getCloudState: vi.fn(async () => ({
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    actors: [{ id: 'a-1', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk-b' }],
    demotedBotIds: [],
  })),
  readConfigSnapshot: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [
    { deviceId: 'desk-b', name: 'Studio Mac', online: true, remoteControlEnabled: false, controlEnabled: true, isSelf: false },
  ],
  retryDeviceLinkDeviceList: mocks.retryDeviceList,
}));
vi.mock('../useRemoteBots', () => ({
  useRemoteBots: () => [],
  readRemoteBots: () => [],
  retryRemoteBotRoster: mocks.retryRemoteBotRoster,
}));
vi.mock('../BotSessionContentHeader', () => ({
  BotSessionContentHeaderRegistration: ({ bot }: { bot: { canonicalChat?: boolean } }) => (
    <div data-testid="header-probe" data-canonical={String(bot.canonicalChat)} />
  ),
}));
vi.mock('../BotAvatar', () => ({
  BotAvatar: () => <span data-testid="avatar" />,
}));
vi.mock('../botStore', () => ({
  BotModelSelectionRequiredError: class extends Error {},
  useBotProfiles: () => [],
  getBotProfiles: () => [],
  ensureBotProfilesLoaded: vi.fn(async () => []),
  addBotProfileAndWait: vi.fn(),
  updateBotProfile: vi.fn(),
  chooseBotAvatar: vi.fn(),
  getEffectiveBotModelChain: () => [],
}));

const { CloudCompanionOfflineView } = await import('../CloudCompanionOfflineView');
const { RemoteTeammateSettings } = await import('../RemoteTeammateSettings');

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
  resetCompanionCloudStoreForTests({
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    actors: [{ id: 'a-1', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk-b' }],
    demotedBotIds: [],
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        requestRemoteControlConsent: mocks.requestConsent,
        onRemotePush: () => () => {},
      },
      maker: {
        getCompanionCloudState: mocks.getCloudState,
        onCompanionCloudChanged: () => () => {},
        getCompanionTranscript: mocks.getTranscript,
        takeOverCompanion: mocks.takeOver,
        readCompanionConfigSnapshot: mocks.readConfigSnapshot,
      },
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('controlOff remote control consent UI', () => {
  it('requests remote control in CloudCompanionOfflineView, shows waiting/enabled states, and triggers reconnect', async () => {
    let resolveConsent!: (value: string) => void;
    mocks.requestConsent.mockImplementation(() => new Promise((resolve) => { resolveConsent = resolve; }));

    render(
      <CloudCompanionOfflineView
        botId="bot_mia"
        deviceId="desk-b"
        name="Mia"
        deviceName="Studio Mac"
        controlOff
      />,
    );

    expect(screen.getByTestId('header-probe').dataset.canonical).toBe('true');
    expect(screen.getByRole('button', { name: 'bots.cloud.continueHere' })).toBeTruthy();
    const requestBtn = screen.getByRole('button', { name: 'bots.cloud.remoteControlConsent.request' });
    fireEvent.click(requestBtn);

    expect(mocks.requestConsent).toHaveBeenCalledWith(
      'desk-b',
      'bots.cloud.remoteControlConsent.purpose:{"name":"Mia"}',
    );
    expect(screen.getByText(/bots\.cloud\.remoteControlConsent\.waiting/)).toBeTruthy();

    await act(async () => { resolveConsent('enabled'); });

    await waitFor(() => expect(screen.getByText(/bots\.cloud\.remoteControlConsent\.enabled/)).toBeTruthy());
    expect(mocks.retryDeviceList).toHaveBeenCalledTimes(1);
    expect(mocks.retryRemoteBotRoster).toHaveBeenCalledWith('desk-b');
  });

  it.each([
    ['declined', 'bots.cloud.remoteControlConsent.declined'],
    ['expired', 'bots.cloud.remoteControlConsent.expired'],
    ['no_response', 'bots.cloud.remoteControlConsent.expired'],
    ['busy', 'bots.cloud.remoteControlConsent.busy'],
    ['unavailable', 'bots.cloud.remoteControlConsent.unavailable'],
  ] as const)('surfaces %s feedback without reconnecting', async (outcome, key) => {
    mocks.requestConsent.mockResolvedValue(outcome);
    render(
      <CloudCompanionOfflineView
        botId="bot_mia"
        deviceId="desk-b"
        name="Mia"
        deviceName="Studio Mac"
        controlOff
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.remoteControlConsent.request' }));
    });

    expect(screen.getByText(new RegExp(key.replace(/\./g, '\\.')))).toBeTruthy();
    expect(mocks.retryDeviceList).not.toHaveBeenCalled();
    expect(mocks.retryRemoteBotRoster).not.toHaveBeenCalled();
  });

  it('ignores a late consent reply after account switch', async () => {
    let resolveConsent!: (value: string) => void;
    mocks.requestConsent.mockImplementation(() => new Promise((resolve) => { resolveConsent = resolve; }));

    render(
      <CloudCompanionOfflineView
        botId="bot_mia"
        deviceId="desk-b"
        name="Mia"
        deviceName="Studio Mac"
        controlOff
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.remoteControlConsent.request' }));
    setDataOwnerGeneration('owner-b');
    await act(async () => { resolveConsent('enabled'); });

    expect(mocks.retryDeviceList).not.toHaveBeenCalled();
    expect(mocks.retryRemoteBotRoster).not.toHaveBeenCalled();
  });

  it('offers remote control request and offline config copy in RemoteTeammateSettings when controlOff', async () => {
    mocks.requestConsent.mockResolvedValue('declined');
    render(
      <RemoteTeammateSettings
        bot={{
          id: 'bot_mia',
          deviceId: 'desk-b',
          deviceName: 'Studio Mac',
          name: 'Mia',
          avatar: '🤖',
          avatarColor: 'violet',
          description: '',
          preview: '',
          activityAt: 0,
          sessionId: null,
          online: false,
        }}
        controlOff
        beforeCloseRef={{ current: null }}
        onBack={vi.fn()}
        onDeleted={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'bots.copyConfig.toThisComputerEntry' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.remoteControlConsent.request' }));
    });
    expect(screen.getByText(/bots\.cloud\.remoteControlConsent\.declined/)).toBeTruthy();
  });
});
