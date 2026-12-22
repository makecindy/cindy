// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { CloudSettingsView } from '../CloudSettingsView';
import { createTrialCloudSettingsClient } from '../trialClient';
import { createCloudSettingsClient } from '../client';
import { createDeviceLinkSettingsClient } from '../deviceLinkClient';
import { openRemoteDeviceSettings } from '@/features/cc-agent/sidebar/remoteScheduleNavigation';
const state = vi.hoisted(() => ({
  online: true,
  access: 'allowed',
  deviceId: 'cloud-device-aaaaaaaaaaaaaaaaaaaaaaaa',
  remoteDesktopEnabled: undefined as boolean | undefined,
}));
vi.mock('../CloudInstanceAccess', () => ({ useCloudInstanceAccess: () => state.access, useCloudInstanceAccessUnverified: () => false }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', dataOwnerId: 'owner-a' }),
}));
vi.mock('@/contexts/dataOwnerGeneration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/dataOwnerGeneration')>()),
  isDataOwnerGenerationCurrent: () => true,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [
    {
      deviceId: state.deviceId,
      name: 'Cloud A',
      isSelf: false,
      online: state.online,
      remoteControlEnabled: false,
      controlEnabled: false,
      remoteDesktopEnabled: state.remoteDesktopEnabled,
    },
  ],
}));
vi.mock('../CloudModelSettings', () => ({
  CloudAuxiliarySettings: () => null,
  CloudBotsSettings: () => null,
  CloudSubagentSettings: () => null,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('../client', () => ({ createCloudSettingsClient: vi.fn() }));
vi.mock('../deviceLinkClient', () => ({ createDeviceLinkSettingsClient: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.online = true;
  state.access = 'allowed';
  state.remoteDesktopEnabled = undefined;
});
it.each(['checking', 'hidden'])(
  'does not connect or render cloud settings while access is %s',
  (access) => {
    state.access = access;
    render(
      <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
        <Routes>
          <Route path="/cloud-settings" element={<CloudSettingsView />} />
          <Route path="/settings" element={<p>Local settings</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(createCloudSettingsClient).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cloud-settings')).toBeNull();
    if (access === 'hidden') expect(screen.getByText('Local settings')).toBeTruthy();
  },
);
it('uses the Main bridge even if device-link remote control is disabled', async () => {
  const bridge = {},
    client = createTrialCloudSettingsClient();
  Object.assign(window, {
    electronAPI: { cloudSettings: bridge, cloudLoginWindow: { onCompleted: () => () => {} } },
  });
  vi.mocked(createCloudSettingsClient).mockReturnValue(client);
  const connect = vi.spyOn(client, 'connect');
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  await waitFor(() => expect(connect).toHaveBeenCalled());
  expect(createCloudSettingsClient).toHaveBeenCalledWith(
    state.deviceId,
    bridge,
    expect.any(Function),
  );
  expect(screen.queryByText('settings.ghosts.remote.offlineNotice')).toBeNull();
});
it('sends only the completed Worker limit to the selected cloud instance', async () => {
  const user = userEvent.setup();
  const client = createTrialCloudSettingsClient();
  const save = vi.spyOn(client, 'save');
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(client);
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}&tab=general`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  const hard = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerHardLimit');
  await user.clear(hard);
  await user.keyboard('1');
  expect(hard.value).toBe('1');
  expect(save).not.toHaveBeenCalled();
  await user.keyboard('0{Enter}');
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]![1]).toEqual({ workerHardLimit: 10 });
  expect(hard.value).toBe('10');
});
it('loads the plugin page for the selected instance only once its category is opened', async () => {
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(createTrialCloudSettingsClient());
  const Plugins = vi.fn((props: { deviceId: string; name: string; active: boolean }) => (
    <p data-testid="plugins">{`${props.deviceId} ${props.name} ${props.active}`}</p>
  ));
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView plugins={Plugins} />
    </MemoryRouter>,
  );
  await screen.findByRole('tab', { name: 'settings.tabs.ghosts' });
  expect(Plugins).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.ghosts' }));
  expect((await screen.findByTestId('plugins')).textContent).toBe(`${state.deviceId} Cloud A true`);
  const notice = screen.getByText('settings.ghosts.remote.managingTarget').closest('[role="status"]')!;
  expect(
    notice.compareDocumentPosition(screen.getByTestId('plugins')) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.general' }));
  await waitFor(() =>
    expect(screen.getByTestId('plugins').textContent).toBe(`${state.deviceId} Cloud A false`),
  );
});
it.each([
  [undefined, true],
  [true, true],
  [false, false],
])('with remote desktop reported as %s, the instance offers its desktop for plugins: %s', async (remoteDesktopEnabled, offered) => {
  state.remoteDesktopEnabled = remoteDesktopEnabled;
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(createTrialCloudSettingsClient());
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('tab', { name: 'settings.tabs.ghosts' }));
  await screen.findByText('bots.remoteSettings.finishOnHost');
  expect(!!screen.queryByRole('button', { name: 'cloudSettings.openInCloudDesktop' })).toBe(offered);
});
it.each([['tab=instance'], ['section=maintenance']])(
  'sends the overview link %s to the device card',
  async (query) => {
    const client = createTrialCloudSettingsClient();
    Object.assign(window, { electronAPI: { cloudSettings: {} } });
    vi.mocked(createCloudSettingsClient).mockReturnValue(client);
    const connect = vi.spyOn(client, 'connect');
    const Where = () => <p>{useLocation().search}</p>;
    render(
      <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}&${query}`]}>
        <Routes>
          <Route path="/cloud-settings" element={<CloudSettingsView />} />
          <Route path="/settings" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText(new RegExp(`device=${state.deviceId}`))).toBeTruthy();
    expect(connect).not.toHaveBeenCalled();
  },
);
it.each([
  ['ghosts', 'settings.tabs.ghosts'],
  ['general', 'settings.tabs.general'],
])('opens an old tab=%s link on the closest shown category', async (tab, landing) => {
  const client = createTrialCloudSettingsClient();
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(client);
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}&tab=${tab}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(screen.getByRole('tab', { name: landing }).getAttribute('aria-selected')).toBe('true'),
  );
});
it('does not connect or wake an offline instance', async () => {
  state.online = false;
  const client = createTrialCloudSettingsClient();
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(client);
  const connect = vi.spyOn(client, 'connect');
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  expect(connect).not.toHaveBeenCalled();
});
const cisView = (patch: Record<string, unknown>) => ({
  instanceId: 'instance-a',
  deviceId: state.deviceId,
  name: 'CIS cloud',
  nameSequence: 1,
  ordinal: null,
  desiredState: 'running',
  runtimeState: 'running',
  ready: true,
  version: '0.1.119-cloud.3',
  imageId: null,
  updateAvailable: false,
  latestVersion: null,
  upgradeState: 'idle',
  observedAtMs: 1,
  maintenance: null,
  ...patch,
});

it('loads CIS settings without a local relay and disables them when CIS becomes unavailable', async () => {
  state.online = false;
  const client = createTrialCloudSettingsClient();
  const instance = vi.fn().mockResolvedValue(cisView({}));
  client.instance = instance;
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(client);
  const connect = vi.spyOn(client, 'connect');
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  await waitFor(() => expect(connect).toHaveBeenCalled());
  expect(screen.queryByText('settings.ghosts.remote.offlineNotice')).toBeNull();
  instance.mockRejectedValue(new Error('CLOUD_SETTINGS_SCOPE_CHANGED'));
  await act(async () => window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(screen.getByText('settings.ghosts.remote.offlineNotice')).toBeTruthy());
});
it.each(['stopped', 'login-required', 'unready', 'wrong-target'])(
  'does not use stale DeviceLink presence to open a CIS %s target',
  async (status) => {
    state.online = true;
    const client = createTrialCloudSettingsClient();
    const instance = vi.fn().mockResolvedValue(
      cisView({
        deviceId:
          status === 'wrong-target' ? 'cloud-device-bbbbbbbbbbbbbbbbbbbbbbbb' : state.deviceId,
        name: 'CIS cloud',
        ready: status !== 'unready',
        desiredState: status === 'stopped' ? 'stopped' : 'running',
        loginRequired: status === 'login-required',
      }),
    );
    client.instance = instance;
    Object.assign(window, { electronAPI: { cloudSettings: {} } });
    vi.mocked(createCloudSettingsClient).mockReturnValue(client);
    const connect = vi.spyOn(client, 'connect');
    render(
      <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
        <CloudSettingsView />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getByText('settings.ghosts.remote.offlineNotice')).toBeTruthy();
    expect(connect).not.toHaveBeenCalled();
  },
);
it.each([
  ['an active operation', true, { upgradeOperation: { operationId: 'op', phase: 'backup-running', active: true, updatedAtMs: 2_000 } }],
  ['a finished operation newer than the last observation, with DeviceLink offline', false, { observedAtMs: 1_000, upgradeOperation: { operationId: 'op', phase: 'completed', active: false, updatedAtMs: 2_000 } }],
] as const)('says the instance is upgrading during %s instead of a read failure', async (_label, linkOnline, patch) => {
  state.online = linkOnline;
  const client = createTrialCloudSettingsClient();
  client.instance = vi.fn().mockResolvedValue(cisView(patch));
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockReturnValue(client);
  const connect = vi.spyOn(client, 'connect');
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  expect(await screen.findByText('cloudSettings.upgradingNotice')).toBeTruthy();
  expect(screen.queryByText('cloudSettings.targetUnavailable')).toBeNull();
  expect(connect).not.toHaveBeenCalled();
});
it('shows the released categories whatever scope a dev build stored, and offers no scope switch', async () => {
  localStorage.setItem('cloud-preview:settings-scope', 'all');
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createCloudSettingsClient).mockImplementation(() => createTrialCloudSettingsClient());
  render(
    <MemoryRouter initialEntries={[`/cloud-settings?deviceId=${state.deviceId}`]}>
      <CloudSettingsView />
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getAllByRole('tab').length).toBeGreaterThan(0));
  const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
  expect(tabs.at(-1)).toBe('cloudSettings.moreSettings');
  expect(tabs).toContain('settings.tabs.ghosts');
  expect(screen.queryByRole('button', { name: 'cloudSettings.instance.title' })).toBeNull();
  localStorage.clear();
});

it.each(['desk-1', 'cloud-device-bbbbbbbbbbbbbbbbbbbbbbbb'])('opens a share on %s and still returns to the conversation after the page consumes it', async (deviceId) => {
  const cloudId = state.deviceId;
  state.deviceId = deviceId;
  window.location.hash = '#/cc-agent/session-1';
  onTestFinished(() => { state.deviceId = cloudId; window.location.hash = ''; });
  Object.assign(window, { electronAPI: { cloudSettings: {} } });
  vi.mocked(createDeviceLinkSettingsClient).mockImplementation(() => createTrialCloudSettingsClient());
  vi.mocked(createCloudSettingsClient).mockImplementation(() => createTrialCloudSettingsClient());
  const Conversation = () => {
    const navigate = useNavigate();
    return (
      <button type="button" onClick={() => openRemoteDeviceSettings(navigate, deviceId, 'providers', { shareId: 's1' })}>
        open
      </button>
    );
  };
  const ConsumeShare = () => {
    const [params, setParams] = useSearchParams();
    return (
      <button
        type="button"
        data-share={params.get('receivedShare') ?? ''}
        onClick={() => { const next = new URLSearchParams(params); next.delete('receivedShare'); setParams(next, { replace: true }); }}
      >
        consume
      </button>
    );
  };
  render(
    <MemoryRouter initialEntries={['/cc-agent/session-1']}>
      <Routes>
        <Route path="/cc-agent/session-1" element={<Conversation />} />
        <Route path="/device-settings" element={<><CloudSettingsView /><ConsumeShare /></>} />
        <Route path="/settings" element={<p>My devices</p>} />
        <Route path="/cc-agent" element={<p>New task</p>} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  const consume = await screen.findByRole('button', { name: 'consume' });
  expect(consume.getAttribute('data-share')).toBe('s1');
  fireEvent.click(consume);
  fireEvent.click(await screen.findByRole('button', { name: 'settings.back' }));
  expect(await screen.findByRole('button', { name: 'open' })).toBeTruthy();
  expect(screen.queryByText('My devices')).toBeNull();
  expect(screen.queryByText('New task')).toBeNull();
});
