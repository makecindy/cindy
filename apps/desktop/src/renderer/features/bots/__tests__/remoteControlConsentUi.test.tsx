// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { RemoteControlConsentResult } from '../../../../shared/deviceLinkIpc';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  retryDevices: vi.fn(),
  retryRoster: vi.fn(),
  requestConsent: vi.fn(),
  transcript: vi.fn(),
  takeOver: vi.fn(),
  cloudState: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('../BotSessionContentHeader', () => ({
  BotSessionContentHeaderRegistration: () => null,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [{
    deviceId: 'desk-b',
    name: 'Studio Mac',
    platform: 'darwin',
    app: 'cindy',
    appVersion: '1.0.0',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: false,
    controlEnabled: true,
    isSelf: false,
  }],
  retryDeviceLinkDeviceList: mocks.retryDevices,
}));
vi.mock('../useRemoteBots', () => ({
  retryRemoteBotRoster: mocks.retryRoster,
}));

const { CloudCompanionOfflineView } = await import('../CloudCompanionOfflineView');
const { RemoteTeammateSettings } = await import('../RemoteTeammateSettings');

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
  setRemoteBotsSnapshot([], 'owner-a');
  resetCompanionCloudStoreForTests({
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    actors: [{ id: 'actor-1', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk-b' }],
    demotedBotIds: [],
  });
  mocks.transcript.mockResolvedValue({ messages: [] });
  mocks.cloudState.mockResolvedValue({
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    actors: [{ id: 'actor-1', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk-b' }],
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
        getCompanionCloudState: mocks.cloudState,
        onCompanionCloudChanged: () => () => {},
        getCompanionTranscript: mocks.transcript,
        takeOverCompanion: mocks.takeOver,
        getCompanionProfileSnapshot: vi.fn(),
      },
    },
  });
});

afterEach(cleanup);

describe('remote control consent UI for controlOff companions', () => {
  it('shows request-remote-control alongside continue-here in CloudCompanionOfflineView and recovers on enabled', async () => {
    let settle!: (value: RemoteControlConsentResult) => void;
    mocks.requestConsent.mockReturnValueOnce(new Promise<RemoteControlConsentResult>((resolve) => { settle = resolve; }));

    render(
      <CloudCompanionOfflineView
        botId="bot_mia"
        deviceId="desk-b"
        name="Mia"
        deviceName="Studio Mac"
        controlOff
      />,
    );

    const requestBtn = screen.getByRole('button', { name: 'bots.cloud.requestRemoteControl' }) as HTMLButtonElement;
    expect(screen.getByRole('button', { name: 'bots.cloud.continueHere' })).toBeTruthy();

    fireEvent.click(requestBtn);
    expect(mocks.requestConsent).toHaveBeenCalledExactlyOnceWith(
      'desk-b',
      `bots.cloud.requestRemoteControlPurpose:${JSON.stringify({ name: 'Mia' })}`,
    );
    expect(screen.getByText(`bots.cloud.requestRemoteControlPending:${JSON.stringify({ device: 'Studio Mac' })}`)).toBeTruthy();
    expect(requestBtn.disabled).toBe(true);

    await act(async () => settle('enabled'));
    expect(screen.getByText(`bots.cloud.requestRemoteControlEnabled:${JSON.stringify({ device: 'Studio Mac' })}`)).toBeTruthy();
    expect(mocks.retryDevices).toHaveBeenCalledTimes(1);
    expect(mocks.retryRoster).toHaveBeenCalledExactlyOnceWith('desk-b');
  });

  it.each([
    ['declined', 'bots.cloud.requestRemoteControlDeclined'],
    ['expired', 'bots.cloud.requestRemoteControlExpired'],
    ['busy', 'bots.cloud.requestRemoteControlBusy'],
    ['no_response', 'bots.cloud.requestRemoteControlNoResponse'],
    ['unavailable', 'bots.cloud.requestRemoteControlUnavailable'],
  ] as const)('reports %s feedback without auto-retrying or triggering reconnect', async (outcome, expectedKey) => {
    mocks.requestConsent.mockResolvedValueOnce(outcome);
    render(
      <CloudCompanionOfflineView
        botId="bot_mia"
        deviceId="desk-b"
        name="Mia"
        deviceName="Studio Mac"
        controlOff
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.requestRemoteControl' }));
    await waitFor(() => {
      expect(screen.getByText(`${expectedKey}:${JSON.stringify({ device: 'Studio Mac' })}`)).toBeTruthy();
    });
    expect(mocks.requestConsent).toHaveBeenCalledTimes(1);
    expect(mocks.retryDevices).not.toHaveBeenCalled();
    expect(mocks.retryRoster).not.toHaveBeenCalled();
  });

  it('drops a late consent response after switching accounts', async () => {
    let settle!: (value: RemoteControlConsentResult) => void;
    mocks.requestConsent.mockReturnValueOnce(new Promise<RemoteControlConsentResult>((resolve) => { settle = resolve; }));
    render(
      <CloudCompanionOfflineView
        botId="bot_mia"
        deviceId="desk-b"
        name="Mia"
        deviceName="Studio Mac"
        controlOff
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.requestRemoteControl' }));
    setDataOwnerGeneration('owner-b');
    await act(async () => settle('enabled'));
    expect(mocks.retryDevices).not.toHaveBeenCalled();
    expect(mocks.retryRoster).not.toHaveBeenCalled();
  });

  it('offers request-remote-control and offline config copy in RemoteTeammateSettings when controlOff', async () => {
    mocks.requestConsent.mockResolvedValueOnce('declined');
    render(
      <RemoteTeammateSettings
        bot={{
          id: 'bot_mia',
          deviceId: 'desk-b',
          deviceName: 'Studio Mac',
          name: 'Mia',
          avatar: '',
          avatarColor: 'blue',
          description: '',
          preview: '',
          activityAt: 1,
          sessionId: null,
          online: false,
        }}
        controlOff
        beforeCloseRef={{ current: null }}
        onBack={() => {}}
        onDeleted={() => {}}
      />,
    );

    expect(screen.getByRole('button', { name: 'bots.configSync.copyToThisComputer' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.requestRemoteControl' }));
    await waitFor(() => {
      expect(screen.getByText(`bots.cloud.requestRemoteControlDeclined:${JSON.stringify({ device: 'Studio Mac' })}`)).toBeTruthy();
    });
  });
});
