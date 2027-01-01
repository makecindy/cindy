// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceChipStrip } from '../DeviceChipStrip';
import { DeviceLampsContext } from '../deviceLampsContext';
import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import type { SwitcherDevice } from '@/features/device-link/switcherDevices';

const mocks = vi.hoisted(() => ({
  devices: [] as SwitcherDevice[],
  selectedDeviceId: 'all' as MachineSelection,
  select: vi.fn(),
  toggle: vi.fn(),
  navigateToView: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useMachineSwitcher: () => ({
    devices: mocks.devices,
    selectedDeviceId: mocks.selectedDeviceId,
    select: mocks.select,
    toggle: mocks.toggle,
  }),
}));
vi.mock('@/hooks/useActiveMainView', () => ({
  useActiveMainView: () => ({ navigateToView: mocks.navigateToView }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: mocks.toastWarning } }));

function device(deviceId: string, patch: Partial<SwitcherDevice> = {}): SwitcherDevice {
  return { deviceId, name: deviceId, status: 'connected', online: true, ...patch };
}

const devices = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => device(id));

function renderStrip(lamps: ReadonlyMap<string, { running: boolean; dotTone: 'error' }>) {
  mocks.devices = devices;
  mocks.selectedDeviceId = 'all';
  return render(
    <MemoryRouter>
      <DeviceLampsContext.Provider value={lamps}>
        <DeviceChipStrip />
      </DeviceLampsContext.Provider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  appNotRunningDevicesStore.clearAll();
  vi.useRealTimers();
});

it('describes a computer whose app is not running and still lets the user pick it', () => {
  vi.useFakeTimers();
  renderStrip(new Map());
  const chip = screen.getByRole('button', { name: 'a' });
  expect(chip.getAttribute('aria-description')).toBeNull();
  act(() => {
    appNotRunningDevicesStore.noteNotRunning('a');
    vi.advanceTimersByTime(APP_NOT_RUNNING_CONFIRM_MS);
    appNotRunningDevicesStore.noteNotRunning('a');
  });
  expect(chip.getAttribute('aria-description')).toBe('settings.devices.status.appNotRunning');
  fireEvent.click(chip);
  expect(mocks.select).toHaveBeenCalledWith(['a']);
  act(() => appNotRunningDevicesStore.clear('a'));
  expect(chip.getAttribute('aria-description')).toBeNull();
});

describe('DeviceChipStrip overflow menu', () => {
  it('closes the menu and an inline status tip with one Escape', () => {
    vi.useFakeTimers();
    renderStrip(new Map([['a', { running: false, dotTone: 'error' }]]));
    const trigger = screen.getByRole('button', { name: 'ccAgent.sidebar.deviceView.moreDevices' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('menu')).toBeTruthy();
    const inline = screen.getByRole('button', { name: 'a' });
    fireEvent.pointerMove(inline, { pointerType: 'mouse' });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByRole('tooltip').textContent).toBe('agentIsland.native.error');
    fireEvent.keyDown(document.activeElement ?? inline, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
