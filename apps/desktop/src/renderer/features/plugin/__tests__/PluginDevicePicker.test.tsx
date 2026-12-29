/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginDevicePicker, usePluginDeviceDirectory } from '../PluginDevicePicker';

const mockState = vi.hoisted(() => ({
  devices: [
    {
      deviceId: 'peer-direct',
      name: 'Studio Mac',
      isSelf: false,
      online: true,
      controlEnabled: true,
      remoteControlEnabled: true,
      platform: 'darwin',
    },
    {
      deviceId: 'peer-relay-only',
      name: 'Office Mini',
      isSelf: false,
      online: true,
      controlEnabled: true,
      remoteControlEnabled: true,
      platform: 'darwin',
    },
  ],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mockState.devices,
}));

let originalElectronAPI: unknown;

beforeEach(() => {
  originalElectronAPI = (window as { electronAPI?: unknown }).electronAPI;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  if (originalElectronAPI === undefined) {
    delete (window as { electronAPI?: unknown }).electronAPI;
  } else {
    (window as { electronAPI?: unknown }).electronAPI = originalElectronAPI;
  }
  vi.unstubAllGlobals();
});

function PickerHarness({ selected }: { selected: { deviceId: string; name: string } | null }) {
  const directory = usePluginDeviceDirectory(selected);
  return <PluginDevicePicker selected={selected} onSelect={vi.fn()} directory={directory} />;
}

it('shows direct-connected peer as online in the dropdown menu while relay is not online', async () => {
  let emitStatus!: (state: { status: string; directDataDeviceIds?: string[] }) => void;
  (window as { electronAPI?: unknown }).electronAPI = {
    deviceLink: {
      getState: vi.fn(async () => ({
        linkStatus: 'connecting',
        directDataDeviceIds: ['peer-direct'],
      })),
      onStatusChanged: vi.fn((listener: typeof emitStatus) => {
        emitStatus = listener;
        return () => {};
      }),
    },
  };

  render(<PickerHarness selected={{ deviceId: 'peer-direct', name: 'Studio Mac' }} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const trigger = screen.getByRole('button', { name: 'settings.ghosts.remote.device' });
  expect(within(trigger).queryByText('settings.ghosts.remote.offline')).toBeNull();

  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);

  const directItem = await screen.findByRole('menuitem', { name: /Studio Mac/ });
  const relayOnlyItem = screen.getByRole('menuitem', { name: /Office Mini/ });
  expect(within(directItem).queryByText('settings.ghosts.remote.offline')).toBeNull();
  expect(within(relayOnlyItem).getByText('settings.ghosts.remote.offline')).toBeTruthy();

  await act(async () => {
    emitStatus({ status: 'connecting', directDataDeviceIds: [] });
  });
  expect(within(directItem).getByText('settings.ghosts.remote.offline')).toBeTruthy();
  expect(within(trigger).getByText('settings.ghosts.remote.offline')).toBeTruthy();
});
