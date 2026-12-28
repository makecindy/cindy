// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const directory = vi.hoisted(() => ({ devices: [] as { deviceId: string; online: boolean; isSelf: boolean }[] }));
const arrivals = vi.hoisted(() => ({
  pendingNewDevices: [] as { deviceId: string; name: string; platform: string; controlling: boolean }[],
  acknowledgeAll: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'cloud' }) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => directory.devices,
}));
vi.mock('../deviceSeenRegistry', () => ({ useNewDeviceArrival: () => arrivals }));

import { sharedTaskGuestPeer } from '@cindy/device-link';
import { __resetControlledBannerForTests } from '../ControlledBanner';
import { DeviceConnectionIndicator, NewDeviceArrivalNotice } from '../DeviceConnectionIndicator';
import {
  __resetDeviceStatusModalStoreForTests,
  useDeviceStatusModalState,
} from '../deviceStatusModalStore';

describe('device connection indicator', () => {
  beforeEach(() => {
    __resetControlledBannerForTests();
    __resetDeviceStatusModalStoreForTests();
    directory.devices = [
      { deviceId: 'self', online: true, isSelf: true },
      { deviceId: 'mac-viewer', online: true, isSelf: false },
    ];
  });

  afterEach(() => {
    cleanup();
    arrivals.pendingNewDevices = [];
    __resetControlledBannerForTests();
    __resetDeviceStatusModalStoreForTests();
  });

  it('uses static orange dot for viewing, breathing orange dot for executing, green dot for idle, no tinted pill background, and ignores scoped SharedTask guests', async () => {
    const guestPeer = sharedTaskGuestPeer('task-1', 'member-1', 'guest-dev');
    let pushControlled!: (payload: {
      controllers: { deviceId: string; name: string; activity?: 'viewing' | 'executing' }[];
    }) => void;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          getState: vi.fn(async () => ({
            remoteControlEnabled: true,
            keepAwake: false,
            linkStatus: 'online' as const,
            connectionIssue: null,
            standby: false,
            controlledBy: [
              { deviceId: guestPeer, name: 'Guest', activity: 'executing' as const },
              { deviceId: 'mac-viewer', name: 'Viewer Mac', activity: 'viewing' as const },
            ],
            revokedControllers: [],
            disabledControlDeviceIds: [],
            unresponsiveDeviceIds: [],
          })),
          onControlledState: vi.fn((cb: typeof pushControlled) => {
            pushControlled = cb;
            return vi.fn();
          }),
        },
      },
    });

    render(<DeviceConnectionIndicator variant="sidebar" />);
    const pill = await screen.findByTestId('device-connection-indicator-sidebar');
    await act(async () => {
      await Promise.resolve();
    });

    const dot = pill.querySelector<HTMLElement>('span[aria-hidden]')!;
    expect(pill.textContent).toBe('1');
    expect(pill.style.backgroundColor).toBe('');
    expect(dot.style.backgroundColor).toBe('var(--status-bar-accent)');
    expect(pill.getAttribute('aria-label')).toContain('remoteDevice.indicator.tooltipViewingOne');
    expect(pill.querySelector('.session-status-breathing')).toBeNull();

    act(() => {
      pushControlled({
        controllers: [
          { deviceId: guestPeer, name: 'Guest', activity: 'executing' },
          { deviceId: 'mac-viewer', name: 'Viewer Mac', activity: 'executing' },
        ],
      });
    });
    expect(pill.textContent).toBe('1');
    expect(pill.style.backgroundColor).toBe('');
    expect(dot.style.backgroundColor).toBe('var(--status-bar-accent)');
    expect(pill.getAttribute('aria-label')).toContain('remoteDevice.indicator.tooltipExecutingOne');
    expect(pill.querySelector('.session-status-breathing')).not.toBeNull();

    act(() => {
      pushControlled({
        controllers: [{ deviceId: guestPeer, name: 'Guest', activity: 'executing' }],
      });
    });
    expect(pill.textContent).toBe('1');
    expect(dot.style.backgroundColor).toBe('var(--remote-status-ready)');
    expect(pill.querySelector('.session-status-breathing')).toBeNull();
  });

  it('opens a new device in the status dialog and marks every new one', () => {
    arrivals.pendingNewDevices = [
      { deviceId: 'new-mac', name: 'New Mac', platform: 'darwin', controlling: false },
      { deviceId: 'new-phone', name: 'New phone', platform: 'ios', controlling: false },
    ];
    const opened: unknown[] = [];
    function Dialog() {
      const { open, tab, deviceId, highlightNewIds } = useDeviceStatusModalState();
      if (open) opened.push({ tab, deviceId, highlightNewIds });
      return null;
    }
    render(<><NewDeviceArrivalNotice sidebarVisible /><Dialog /></>);
    fireEvent.click(screen.getByRole('button', { name: 'remoteDevice.newDeviceNotice.view' }));
    expect(opened.at(-1)).toEqual({
      tab: 'devices', deviceId: 'new-mac', highlightNewIds: ['new-mac', 'new-phone'],
    });
    expect(arrivals.acknowledgeAll).toHaveBeenCalledOnce();
  });
});
