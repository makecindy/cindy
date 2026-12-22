// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MachineSwitcherMenu } from '@/features/cc-agent/sidebar/MachineSwitcherMenu';

const state = vi.hoisted(() => ({
  mode: 'cloud',
  authUser: null as null | { id: string; orgId: string; membershipKind: 'org' },
  selected: vi.fn(),
  toggle: vi.fn(),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: state.mode }),
  useOptionalAuthUser: () => state.authUser,
  useOptionalDataOwnerGeneration: () => 0,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [],
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useMachineSwitcher: () => ({
    devices: [],
    selectedDeviceId: 'all',
    select: state.selected,
    toggle: state.toggle,
  }),
  useRemoteSessionBootstrapLoading: () => false,
}));
vi.mock('@/hooks/useActiveMainView', () => ({
  useActiveMainView: () => ({ navigateToView: vi.fn() }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));
afterEach(() => {
  cleanup();
  state.mode = 'cloud';
  state.authUser = null;
  delete (window as { electronAPI?: unknown }).electronAPI;
  vi.clearAllMocks();
});

async function setup() {
  render(
    <MemoryRouter initialEntries={['/cc-agent/new']}>
      <Routes>
        <Route path="/cc-agent/new" element={<MachineSwitcherMenu />} />
        <Route path="/cloud-settings" element={<p>native cloud settings</p>} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
  await screen.findByRole('menu');
}
it.each(['cloud', 'local'])(
  'keeps instance management inside Settings, not the device menu (%s)',
  async (mode) => {
    state.mode = mode;
    await setup();
    expect(screen.queryByRole('menuitem', { name: 'cloudSettings.instance.title' })).toBeNull();
    expect(
      screen.getByRole('menuitem', { name: 'ccAgent.sidebar.machineSwitcher.manageDevices' }),
    ).toBeTruthy();
    expect(state.selected).not.toHaveBeenCalled();
    expect(state.toggle).not.toHaveBeenCalled();
  },
);

it('keeps cloud computer actions out of the sidebar machine menu even for eligible org members', async () => {
  const cloudComputerEntry = vi.fn(async () => ({
    enabled: true,
    membershipId: 'member-1',
    organizationId: 'org-1',
    url: 'https://console.example.test/console/orgs/org-1/personal/cloud',
    computer: { status: 'linked' },
    canAdd: true,
  }));
  state.authUser = { id: 'member-1', orgId: 'org-1', membershipKind: 'org' };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { deviceLink: { cloudComputerEntry } },
  });

  await setup();
  await act(async () => {
    await Promise.resolve();
  });

  expect(
    screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.machineSwitcher.manageCloud' }),
  ).toBeNull();
  expect(
    screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.machineSwitcher.addCloud' }),
  ).toBeNull();
  expect(
    screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.machineSwitcher.preparingCloud' }),
  ).toBeNull();
  expect(cloudComputerEntry).not.toHaveBeenCalled();
  expect(
    screen.getByRole('menuitem', { name: 'ccAgent.sidebar.machineSwitcher.manageDevices' }),
  ).toBeTruthy();
});
