// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { port?: number }) =>
      key === 'settings.remoteControl.relay.errors.PORT_IN_USE' ? `${key}:${values?.port}` : key,
  }),
}));

const { deviceLinkSettings } = vi.hoisted(() => ({
  deviceLinkSettings: {
    enabled: true,
    linkStatus: 'online',
    connectionIssue: null,
    devices: [
      {
        deviceId: 'self',
        name: 'Studio Mac',
        platform: 'darwin',
        appVersion: '1.0.0',
        lastSeenAt: null,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: true,
      },
    ],
    controlledBy: [],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    listError: null,
    refreshing: false,
  },
}));
vi.mock('@/hooks/useDeviceLinkSettings', () => ({
  useDeviceLinkSettings: () => deviceLinkSettings,
}));
const { authUser } = vi.hoisted(() => ({
  authUser: { current: null as null | { id: string; orgId: string; membershipKind: 'org' } },
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud' }),
  useOptionalAuthUser: () => authUser.current,
  useOptionalDataOwnerGeneration: () => 0,
}));
vi.mock('../components/settings/MyDevicesPanel', () => ({
  MyDevicesPanel: ({
    variant,
    focusDeviceId,
    focusRequestKey,
    onDismissDeviceFocus,
  }: {
    variant?: string;
    focusDeviceId?: string | null;
    focusRequestKey?: string | null;
    onDismissDeviceFocus?: (requestKey: string) => void;
  }) => (
    <div
      data-testid={`my-devices-panel-${variant ?? 'all'}`}
      data-focus-device={focusDeviceId ?? ''}
      data-focus-key={focusRequestKey ?? ''}
    >
      {onDismissDeviceFocus && focusRequestKey && (
        <button type="button" onClick={() => onDismissDeviceFocus(focusRequestKey)}>close details</button>
      )}
    </div>
  ),
}));
vi.mock('../components/settings/RemoteSection', () => ({
  RemoteSection: () => <div data-testid="remote-section" />,
}));

import { RemoteControlSection } from '@/components/settings/RemoteControlSection';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { _resetRemoteConnectionV2ForTests } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { toast } from '@/lib/toast';

const devicesHeader = () =>
  screen.getByRole('button', { name: /^settings\.remoteControl\.sections\.myDevices/ });

function DeepLinkTrigger() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/settings?tab=remote-control&section=devices')}>
      go devices
    </button>
  );
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="search">{location.search}</span>;
}

const currentSearch = () => screen.getByTestId('search').textContent ?? '';

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      remoteSsh: {
        list: vi.fn(async () => ({ hosts: [] })),
        onStatusChanged: vi.fn(() => vi.fn()),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RemoteControlSection devices deep link', () => {
  it('renders the devices section expanded on the very first paint', () => {
    const firstPaint = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/settings?tab=remote-control&section=devices']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );

    expect(firstPaint).toMatch(
      /aria-expanded="true"[\s\S]{0,300}?settings\.remoteControl\.sections\.myDevices/,
    );
    expect(firstPaint).not.toMatch(
      /aria-expanded="false"[\s\S]{0,300}?settings\.remoteControl\.sections\.myDevices/,
    );
  });

  it('keeps the deep link when it arrives while the page is already mounted', async () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control']}>
        <LocationProbe />
        <DeepLinkTrigger />
        <RemoteControlSection />
      </MemoryRouter>,
    );
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'go devices' }));
    await waitFor(() => expect(devicesHeader().getAttribute('aria-expanded')).toBe('true'));

    expect(currentSearch()).toContain('section=devices');
  });

  it('drops the section param once the user collapses the list', async () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control&section=devices']}>
        <LocationProbe />
        <RemoteControlSection />
      </MemoryRouter>,
    );

    fireEvent.click(devicesHeader());

    await waitFor(() => expect(currentSearch()).not.toContain('section=devices'));
    expect(currentSearch()).toContain('tab=remote-control');
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('false');
  });

  it('hands the device focus param to both device panels once the list is expanded', () => {
    render(
      <MemoryRouter
        initialEntries={['/settings?tab=remote-control&section=devices&device=phone-1']}
      >
        <RemoteControlSection />
      </MemoryRouter>,
    );

    expect(devicesHeader().getAttribute('aria-expanded')).toBe('true');
    for (const variant of ['self', 'others']) {
      const panel = screen.getByTestId(`my-devices-panel-${variant}`);
      expect(panel.getAttribute('data-focus-device')).toBe('phone-1');
      expect(panel.getAttribute('data-focus-key')).toMatch(/^phone-1:/);
    }
  });

  it('ignores a device param that is not part of the devices deep link', () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control&device=phone-1']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );

    expect(devicesHeader().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('my-devices-panel-others').getAttribute('data-focus-device')).toBe('');
  });

  it('re-requests focus when the same device deep link is opened again', async () => {
    function SameLinkTrigger() {
      const navigate = useNavigate();
      return (
        <button
          type="button"
          onClick={() => navigate('/settings?tab=remote-control&section=devices&device=phone-1')}
        >
          go phone
        </button>
      );
    }
    render(
      <MemoryRouter
        initialEntries={['/settings?tab=remote-control&section=devices&device=phone-1']}
      >
        <SameLinkTrigger />
        <RemoteControlSection />
      </MemoryRouter>,
    );
    const panel = () => screen.getByTestId('my-devices-panel-others');
    const firstKey = panel().getAttribute('data-focus-key');

    fireEvent.click(screen.getByRole('button', { name: 'close details' }));
    expect(panel().getAttribute('data-focus-device')).toBe('');
    expect(panel().getAttribute('data-focus-key')).toBe('');
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'go phone' }));

    await waitFor(() => expect(panel().getAttribute('data-focus-key')).not.toBe(firstKey));
    expect(panel().getAttribute('data-focus-key')).toMatch(/^phone-1:/);
    expect(panel().getAttribute('data-focus-device')).toBe('phone-1');
  });

  it('drops the device focus param together with the section when the user collapses', async () => {
    render(
      <MemoryRouter
        initialEntries={['/settings?tab=remote-control&section=devices&device=phone-1']}
      >
        <LocationProbe />
        <RemoteControlSection />
      </MemoryRouter>,
    );

    fireEvent.click(devicesHeader());

    await waitFor(() => expect(currentSearch()).not.toContain('section=devices'));
    expect(currentSearch()).not.toContain('device=');
    expect(currentSearch()).toContain('tab=remote-control');
    expect(screen.getByTestId('my-devices-panel-others').getAttribute('data-focus-device')).toBe('');
  });
});

describe('RemoteControlSection with Agent-Net on', () => {
  const phone = {
    deviceId: 'phone-1',
    name: 'Pixel',
    platform: 'android',
    appVersion: '1.0.0',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: false,
    controlEnabled: true,
    isSelf: false,
  };

  beforeEach(() => {
    localStorage.setItem('remoteConnection.v2', 'on');
    _resetRemoteConnectionV2ForTests();
    deviceLinkSettings.devices.push(phone);
  });

  afterEach(() => {
    localStorage.removeItem('remoteConnection.v2');
    _resetRemoteConnectionV2ForTests();
    deviceLinkSettings.devices.splice(deviceLinkSettings.devices.indexOf(phone), 1);
  });

  it('lists every device in My devices above the topology', () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );

    expect(
      screen.getByRole('radio', { name: 'settings.remoteControl.v2.protocol.agentNet' }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('my-devices-panel-self')).toBeTruthy();
    expect(screen.getByTestId('my-devices-panel-others')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Pixel/ })).toBeTruthy();
  });

  it('reports the conflicting port from the failed protocol switch instead of the loaded relay port', async () => {
    const state = (port: number) => ({
      agentNetEnabled: true,
      available: true,
      mode: 'self-hosted',
      relay: { origin: 'host', role: 'owner', name: 'Studio Mac', baseUrl: `http://127.0.0.1:${port}` },
      host: { enabled: true, running: true, port, suggestedUrls: [] },
      deployments: [],
      pendingRequests: [],
      join: { status: 'idle' },
    });
    const command = vi.fn(async ({ type }: { type: string }) =>
      type === 'set-agent-net' ? { error: 'PORT_IN_USE', state: state(17443) } : { state: state(18443) },
    );
    Object.assign(window.electronAPI, { selfHostedRelay: { command, onChanged: () => vi.fn() } });
    const error = vi.spyOn(toast, 'error');
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );
    await screen.findByText('settings.remoteControl.relay.host.running');
    fireEvent.click(screen.getByRole('radio', { name: 'settings.remoteControl.v2.protocol.deviceLink' }));
    expect(command).toHaveBeenCalledWith({ type: 'set-agent-net', enabled: false });
    await waitFor(() => expect(error).toHaveBeenCalledWith('settings.remoteControl.relay.errors.PORT_IN_USE:17443'));
  });

  it('shows recent activity behind an icon instead of a separate card', async () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );

    const tablists = screen.getAllByRole('tablist');
    expect(tablists).toHaveLength(1);
    expect(tablists[0]?.getAttribute('aria-label')).toBe('settings.remoteControl.v2.tabs.aria');
    expect(screen.queryByRole('tab', { name: 'settings.remoteControl.v2.recent.title' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.v2.recent.title' }));
    const popover = await screen.findByRole('dialog');
    expect(popover.textContent).toContain('settings.remoteControl.v2.recent.empty');
  });

  it('hands a deep link to this computer to its card', () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control&section=devices&device=self']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );

    const panel = screen.getByTestId('my-devices-panel-self');
    expect(panel.getAttribute('data-focus-device')).toBe('self');
    expect(panel.getAttribute('data-focus-key')).toMatch(/^self:/);
  });

  it('focuses another device the deep link points at in My devices, not in the topology', () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control&section=devices&device=phone-1']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );

    expect(devicesHeader().getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByTestId('my-devices-panel-others');
    expect(panel.getAttribute('data-focus-device')).toBe('phone-1');
    expect(panel.getAttribute('data-focus-key')).toMatch(/^phone-1:/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('RemoteControlSection cloud instance deep link', () => {
  it('opens My devices and focuses the instance from the cloud instances link', () => {
    render(
      <MemoryRouter
        initialEntries={[
          '/settings?tab=remote-control&section=remoteControl.cloudInstances&device=cloud-1',
        ]}
      >
        <RemoteControlSection />
      </MemoryRouter>,
    );
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('my-devices-panel-others').getAttribute('data-focus-device')).toBe(
      'cloud-1',
    );
  });

  it('restores the expanded list without focusing anything when coming back from instance settings', async () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control&devices=open']}>
        <LocationProbe />
        <RemoteControlSection />
      </MemoryRouter>,
    );
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('my-devices-panel-others').getAttribute('data-focus-device')).toBe('');
    fireEvent.click(devicesHeader());
    await waitFor(() => expect(currentSearch()).not.toContain('devices=open'));
  });
});

describe('RemoteControlSection cloud computer row', () => {
  const consoleUrl = 'https://console.example.test/console/orgs/org-1/personal/cloud';
  const entry = (computer: unknown, canAdd = false) => ({
    enabled: true,
    membershipId: 'member-1',
    organizationId: 'org-1',
    url: consoleUrl,
    computer,
    canAdd,
  });
  let openExternal: ReturnType<typeof vi.fn>;

  function renderWithEntry(value: unknown, opened = true) {
    openExternal = vi.fn(async () => ({ success: opened }));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        remoteSsh: { list: vi.fn(async () => ({ hosts: [] })), onStatusChanged: vi.fn(() => vi.fn()) },
        deviceLink: { cloudComputerEntry: vi.fn(async () => value) },
        openExternal,
      },
    });
    render(
      <MemoryRouter initialEntries={['/settings?tab=remote-control']}>
        <RemoteControlSection />
      </MemoryRouter>,
    );
  }

  beforeEach(() => {
    authUser.current = { id: 'member-1', orgId: 'org-1', membershipKind: 'org' };
  });
  afterEach(() => {
    authUser.current = null;
  });

  it.each([
    ['no cloud computer yet', entry(null), ['addCloud']],
    ['one being prepared', entry({ status: 'creating' }), ['preparingCloud']],
    ['a running one, room for another', entry({ status: 'linked' }, true), ['manageCloud', 'addCloud']],
  ])('offers the actions for %s, pinned outside the collapsed list', async (_case, value, actions) => {
    renderWithEntry(value);

    for (const action of actions) {
      expect(
        await screen.findByRole('button', { name: `settings.remoteControl.cloudComputer.actions.${action}` }),
      ).toBeTruthy();
    }
    expect(screen.getAllByRole('button', { name: /^settings\.remoteControl\.cloudComputer\.actions\./ })).toHaveLength(
      actions.length,
    );
    expect(devicesHeader().getAttribute('aria-expanded')).toBe('false');
  });

  it('opens the order form for 添加云主机 and the cloud page for 管理云主机', async () => {
    renderWithEntry(entry({ status: 'linked' }, true));

    fireEvent.click(await screen.findByRole('button', { name: 'settings.remoteControl.cloudComputer.actions.addCloud' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.cloudComputer.actions.manageCloud' }));

    const [add, manage] = openExternal.mock.calls.map(([href]) => new URL(href as string));
    expect(add.origin + add.pathname).toBe(consoleUrl);
    expect(add.searchParams.get('add')).toBe('1');
    expect(add.searchParams.get('app')).toBe(BRAND_IDENTITY.primaryScheme);
    expect(manage.origin + manage.pathname).toBe(consoleUrl);
    expect(manage.searchParams.has('add')).toBe(false);
    expect(manage.searchParams.get('app')).toBe(BRAND_IDENTITY.primaryScheme);
  });

  it('shows no cloud computer row for an account without the entry', async () => {
    authUser.current = null;
    renderWithEntry(entry({ status: 'linked' }, true));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('my-devices-panel-self')).toBeTruthy();
    expect(screen.queryByText('settings.remoteControl.cloudComputer.title')).toBeNull();
    expect(screen.queryByRole('button', { name: /^settings\.remoteControl\.cloudComputer\.actions\./ })).toBeNull();
  });

  it('tells the user when the browser does not open the cloud computer page', async () => {
    const error = vi.spyOn(toast, 'error');
    try {
      renderWithEntry(entry({ status: 'linked' }), false);

      fireEvent.click(await screen.findByRole('button', { name: 'settings.remoteControl.cloudComputer.actions.manageCloud' }));

      await waitFor(() => expect(error).toHaveBeenCalledWith('settings.remoteControl.cloudComputer.openFailed'));
    } finally {
      error.mockRestore();
    }
  });
});
