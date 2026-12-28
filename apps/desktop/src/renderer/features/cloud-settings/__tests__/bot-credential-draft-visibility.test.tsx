// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagementCommand, ManagementItem } from '../../../../shared/settingsManagement';
import { CloudBotAuthorization } from '../CloudBotAuthorization';
import { CloudSettingsPanel, CloudSettingsView } from '../CloudSettingsView';
import { createDeviceLinkSettingsClient } from '../deviceLinkClient';
import { createTrialCloudSettingsClient } from '../trialClient';

const auth = vi.hoisted(() => ({ dataOwnerId: 'owner-a' }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', dataOwnerId: auth.dataOwnerId }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () =>
    ['desk-a', 'desk-b'].map((deviceId) => ({
      deviceId,
      name: deviceId,
      isSelf: false,
      online: true,
      remoteControlEnabled: true,
      controlEnabled: true,
    })),
}));
vi.mock('../deviceLinkClient', () => ({ createDeviceLinkSettingsClient: vi.fn() }));
vi.mock('../CloudInstanceAccess', async (original) => ({
  ...(await original<typeof import('../CloudInstanceAccess')>()),
  useCloudInstanceAccessUnverified: () => false,
}));
vi.mock('../CloudModelSettings', () => ({
  CloudAuxiliarySettings: () => null,
  CloudBotsSettings: () => null,
  CloudSubagentSettings: () => null,
}));
vi.mock('../CloudImSettings', async (original) => ({
  ...(await original<typeof import('../CloudImSettings')>()),
  CloudImSettings: () => null,
}));
vi.mock('@/components/settings/HookConnectionsSection', async (original) => ({
  ...(await original<typeof import('@/components/settings/HookConnectionsSection')>()),
  HookConnectionsSection: () => null,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

const SECRET = 'fixture-secret';
const secret = () => screen.getByLabelText<HTMLInputElement>('settings.wecomBot.secretLabel');
const botId = () => screen.getByLabelText<HTMLInputElement>('settings.wecomBot.botIdLabel');
const secretIsHeldInPage = () =>
  [...document.querySelectorAll('input')].some((input) => input.value === SECRET);
const ready = () => waitFor(() => expect(secret().matches(':disabled')).toBe(false));

const openWecom = async () => {
  fireEvent.click(await screen.findByText('settings.wecomBot.title'));
  await ready();
};
const typeDraft = async () => {
  await openWecom();
  fireEvent.change(botId(), { target: { value: 'fixture-bot' } });
  fireEvent.change(secret(), { target: { value: SECRET } });
  expect(secretIsHeldInPage()).toBe(true);
};
const setVisibility = (state: DocumentVisibilityState) =>
  act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  });
const spyClient = () => {
  const client = createTrialCloudSettingsClient();
  const original = client.manage;
  const submitted: ManagementCommand[] = [];
  let ticket: string | undefined;
  const manage = vi.spyOn(client, 'manage').mockImplementation(async (command) => {
    if (command.operation === 'run') submitted.push(structuredClone(command));
    const result = await original(command);
    if (result.kind === 'page' && result.section === 'bots')
      ticket = result.items.find((item) => item.id === 'bot:wecom')?.actions[0]?.id;
    return result;
  });
  const botLists = () =>
    manage.mock.calls.filter(([c]) => c.operation === 'list' && c.section === 'bots').length;
  return { client, manage, botLists, submitted, latestTicket: () => ticket };
};
const minimizeAndRestore = async (botLists: () => number) => {
  await setVisibility('hidden');
  const before = botLists();
  await setVisibility('visible');
  await waitFor(() => expect(botLists()).toBeGreaterThan(before));
  await ready();
};
const renderPanel = (client: ReturnType<typeof createTrialCloudSettingsClient>) =>
  render(
    <CloudSettingsPanel name="Cloud" client={client} online trial initialTab="im-bot" onBack={() => {}} />,
  );

beforeEach(() => {
  auth.dataOwnerId = 'owner-a';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke: async () => {
          throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed');
        },
      },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'visibilityState');
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('refreshing after the window is restored', () => {
  it('keeps the typed draft and submits it with the refreshed ticket', async () => {
    const { client, botLists, submitted, latestTicket } = spyClient();
    renderPanel(client);
    await typeDraft();
    const typedTicket = latestTicket();
    await minimizeAndRestore(botLists);
    await minimizeAndRestore(botLists);
    expect({ botId: botId().value, secret: secret().value }).toEqual({
      botId: 'fixture-bot',
      secret: SECRET,
    });

    const ticket = latestTicket();
    expect(ticket).not.toBe(typedTicket);
    fireEvent.click(screen.getByRole('button', { name: 'settings.wecomBot.connect' }));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatchObject({
      actionId: ticket,
      values: { botId: 'fixture-bot', secret: SECRET },
    });
    await waitFor(() => expect(secretIsHeldInPage()).toBe(false));
  });

  it('keeps the draft out of storage, logs and requests until it is submitted', async () => {
    const written = [
      vi.spyOn(Storage.prototype, 'setItem'),
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {}),
      ),
    ];
    const { client, manage, botLists } = spyClient();
    const view = renderPanel(client);
    await typeDraft();
    await minimizeAndRestore(botLists);
    expect(secret().value).toBe(SECRET);
    view.unmount();
    for (const spy of [...written, manage])
      expect(spy.mock.calls.flat().map((value) => JSON.stringify(value) + String(value)).join())
        .not.toContain(SECRET);
    for (const storage of [localStorage, sessionStorage])
      expect(JSON.stringify({ ...storage })).not.toContain(SECRET);
  });
});

describe('leaving the context the draft was typed for', () => {
  it('clears the secret when another bot is opened', async () => {
    const { client, botLists } = spyClient();
    renderPanel(client);
    await typeDraft();
    await minimizeAndRestore(botLists);
    fireEvent.click(screen.getByText('settings.discordBot.title'));
    await waitFor(() => expect(secretIsHeldInPage()).toBe(false));
    await openWecom();
    expect(secret().value).toBe('');
  });

  it('clears the secret when another settings page is opened', async () => {
    const { client } = spyClient();
    renderPanel(client);
    await typeDraft();
    fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.general' }));
    expect(secretIsHeldInPage()).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.imBot' }));
    await ready();
    expect(secret().value).toBe('');
  });

  it('clears the secret when the settings page is closed and reopened', async () => {
    const { client } = spyClient();
    const view = renderPanel(client);
    await typeDraft();
    view.unmount();
    expect(secretIsHeldInPage()).toBe(false);
    renderPanel(createTrialCloudSettingsClient());
    await openWecom();
    expect(secret().value).toBe('');
  });

  it.each(['device', 'account'])('clears the secret when the %s changes', async (change) => {
    vi.mocked(createDeviceLinkSettingsClient).mockImplementation(() =>
      createTrialCloudSettingsClient(),
    );
    let navigate!: ReturnType<typeof useNavigate>;
    const Navigation = () => {
      navigate = useNavigate();
      return null;
    };
    const page = () => (
      <MemoryRouter initialEntries={['/device-settings?deviceId=desk-a&tab=im-bot']}>
        <Navigation />
        <CloudSettingsView />
      </MemoryRouter>
    );
    const view = render(page());
    await typeDraft();
    act(() => {
      if (change === 'device') navigate('/device-settings?deviceId=desk-b&tab=im-bot');
      else {
        auth.dataOwnerId = 'owner-b';
        view.rerender(page());
      }
    });
    expect(secretIsHeldInPage()).toBe(false);
    await openWecom();
    expect(secret().value).toBe('');
  });

  it.each(['deviceId', 'client', 'online', 'active'] as const)(
    'clears the secret at once when the mounted form receives a different %s',
    async (change) => {
      const props = {
        client: createTrialCloudSettingsClient(),
        deviceId: 'cloud-a',
        name: 'Cloud',
        online: true,
        active: true,
        trial: true,
      };
      const view = render(<CloudBotAuthorization {...props} />);
      await typeDraft();
      const next = {
        deviceId: 'cloud-b',
        client: createTrialCloudSettingsClient(),
        online: false,
        active: false,
      };
      view.rerender(<CloudBotAuthorization {...props} {...{ [change]: next[change] }} />);
      expect(secretIsHeldInPage()).toBe(false);
      view.rerender(<CloudBotAuthorization {...props} />);
      await ready();
      expect(secret().value).toBe('');
    },
  );
});

describe('refreshed list contents', () => {
  const page = (status: ManagementItem['status'], kind: 'password' | 'text') => ({
    kind: 'page' as const,
    section: 'bots' as const,
    offset: 0,
    items: [
      {
        id: 'bot:wecom',
        label: 'WeCom',
        group: 'management.personalBots',
        status,
        actions: [
          {
            id: crypto.randomUUID(),
            intent: 'connect' as const,
            label: 'Connect',
            fields: [
              { name: 'botId', label: 'botId', kind: 'text' as const, required: true, maxLength: 512 },
              { name: 'secret', label: 'secret', kind, required: true, maxLength: 512 },
            ],
            expiresAt: Date.now() + 300_000,
          },
        ],
      },
    ],
  });

  it('clears the secret when the credential field definition changes', async () => {
    const { client, manage } = spyClient();
    manage.mockImplementation(async () => page('disconnected', 'password'));
    const props = { client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true, trial: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    await typeDraft();
    manage.mockImplementation(async () => page('disconnected', 'text'));
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    await waitFor(() => expect(secretIsHeldInPage()).toBe(false));
  });

  it('still rereads the remote bot status once per refresh while keeping the draft', async () => {
    const calls: string[] = [];
    window.electronAPI.deviceLink.invoke = vi.fn(async (_device, _channel, args) => {
      const { call } = (args as [{ call: string }])[0];
      calls.push(call);
      return { ownerGeneration: 1, result: call === 'wecomBot:get-status' ? { status: { kind: 'idle' } } : { hook: {} } };
    }) as typeof window.electronAPI.deviceLink.invoke;
    const { client, manage } = spyClient();
    manage.mockImplementation(async () => page('disconnected', 'password'));
    const props = { client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    await typeDraft();
    const reads = () => calls.filter((call) => call === 'wecomBot:get-status').length;
    await waitFor(() => expect(reads()).toBe(1));
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    await waitFor(() => expect(reads()).toBe(2));
    await ready();
    expect(secret().value).toBe(SECRET);
    expect(reads()).toBe(2);
  });
});
