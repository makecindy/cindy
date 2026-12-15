// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiVirtualDisplayStatus } from '@cindy/device-link';
import { AiVirtualDisplaySetting } from '../AiVirtualDisplaySetting';
import { remoteControlSettings } from '../RemoteControlSection.settings-search';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const toastSuccess = vi.fn();
vi.mock('@/lib/toast', () => ({ toast: { success: (...args: unknown[]) => toastSuccess(...args), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  toastSuccess.mockReset();
});

const macIdle: AiVirtualDisplayStatus = {
  supported: true,
  platform: 'darwin',
  backend: 'macos-cg-virtual-display',
  active: false,
  display: null,
  capabilities: {
    create: true,
    routeWindow: true,
    routeBrowser: true,
    remoteDesktopView: true,
    nonFocusStealing: true,
  },
};

const macRunning: AiVirtualDisplayStatus = {
  ...macIdle,
  active: true,
  display: {
    displayId: '77',
    label: 'Cindy AI Canvas',
    backend: 'macos-cg-virtual-display',
    geometry: { x: 1512, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
    createdAt: 1_700_000_000_000,
    remoteDesktopDisplayId: '77',
  },
};

describe('AiVirtualDisplaySetting', () => {
  it('starts, moves Agent browser, and stops the AI virtual display on macOS', async () => {
    const status = vi.fn(async () => macIdle);
    const create = vi.fn(async () => ({ status: macRunning, created: true }));
    const destroy = vi.fn(async () => ({ status: macIdle, destroyed: true }));
    const routeWindow = vi.fn(async () => ({
      moved: true,
      target: 'browser' as const,
      displayId: '77',
      focusPreserved: true,
    }));
    let listener: ((next: AiVirtualDisplayStatus) => void) | undefined;

    Object.assign(window, {
      electronAPI: {
        aiVirtualDisplay: {
          status,
          create,
          destroy,
          routeWindow,
          onChanged: (cb: (next: AiVirtualDisplayStatus) => void) => {
            listener = cb;
            return () => {
              listener = undefined;
            };
          },
        },
      },
    });

    render(<AiVirtualDisplaySetting />);
    await act(async () => {});

    expect(screen.getByText('aiVirtualDisplay.statusIdle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'aiVirtualDisplay.start' }));
    await act(async () => {});

    expect(create).toHaveBeenCalledOnce();
    expect(screen.getByText('aiVirtualDisplay.statusRunning')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'aiVirtualDisplay.routeBrowser' }));
    await act(async () => {});
    expect(routeWindow).toHaveBeenCalledExactlyOnceWith({ target: 'browser' });
    expect(toastSuccess).toHaveBeenCalledWith('aiVirtualDisplay.routeBrowserSuccess');

    fireEvent.click(screen.getByRole('button', { name: 'aiVirtualDisplay.stop' }));
    await act(async () => {});
    expect(destroy).toHaveBeenCalledOnce();
    expect(screen.getByText('aiVirtualDisplay.statusIdle')).toBeTruthy();

    act(() => {
      listener?.(macRunning);
    });
    expect(screen.getByText('aiVirtualDisplay.statusRunning')).toBeTruthy();
  });

  it('shows fail-closed hints and disables start on Windows and Linux without Xvfb', async () => {
    const windowsStatus: AiVirtualDisplayStatus = {
      supported: false,
      platform: 'win32',
      backend: 'windows-unsupported',
      active: false,
      display: null,
      unsupportedCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
      unsupportedReason: 'Windows requires signed driver',
      capabilities: {
        create: false,
        routeWindow: false,
        routeBrowser: false,
        remoteDesktopView: false,
        nonFocusStealing: false,
      },
    };
    Object.assign(window, {
      electronAPI: {
        aiVirtualDisplay: {
          status: vi.fn(async () => windowsStatus),
          create: vi.fn(),
          destroy: vi.fn(),
          routeWindow: vi.fn(),
          onChanged: () => () => {},
        },
      },
    });
    const first = render(<AiVirtualDisplaySetting />);
    await act(async () => {});
    expect(screen.getByText('aiVirtualDisplay.windowsHint')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'aiVirtualDisplay.start' }) as HTMLButtonElement).disabled).toBe(true);
    first.unmount();

    const linuxMissing: AiVirtualDisplayStatus = {
      supported: false,
      platform: 'linux',
      backend: 'unsupported',
      active: false,
      display: null,
      unsupportedCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
      unsupportedReason: 'Install Xvfb',
      capabilities: {
        create: false,
        routeWindow: false,
        routeBrowser: false,
        remoteDesktopView: false,
        nonFocusStealing: false,
      },
    };
    Object.assign(window, {
      electronAPI: {
        aiVirtualDisplay: {
          status: vi.fn(async () => linuxMissing),
          create: vi.fn(),
          destroy: vi.fn(),
          routeWindow: vi.fn(),
          onChanged: () => () => {},
        },
      },
    });
    render(<AiVirtualDisplaySetting />);
    await act(async () => {});
    expect(screen.getByText('aiVirtualDisplay.linuxDependencyHint')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'aiVirtualDisplay.start' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('silently re-probes virtual display availability when the window regains focus or becomes visible', async () => {
    const linuxMissing: AiVirtualDisplayStatus = {
      supported: false,
      platform: 'linux',
      backend: 'unsupported',
      active: false,
      display: null,
      unsupportedCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
      unsupportedReason: 'Install Xvfb',
      capabilities: {
        create: false,
        routeWindow: false,
        routeBrowser: false,
        remoteDesktopView: false,
        nonFocusStealing: false,
      },
    };
    const linuxReady: AiVirtualDisplayStatus = {
      supported: true,
      platform: 'linux',
      backend: 'linux-xvfb',
      active: false,
      display: null,
      capabilities: {
        create: true,
        routeWindow: false,
        routeBrowser: true,
        remoteDesktopView: false,
        nonFocusStealing: true,
      },
    };

    let current = linuxMissing;
    const status = vi.fn(async () => current);
    Object.assign(window, {
      electronAPI: {
        aiVirtualDisplay: {
          status,
          create: vi.fn(),
          destroy: vi.fn(),
          routeWindow: vi.fn(),
          onChanged: () => () => {},
        },
      },
    });

    const view = render(<AiVirtualDisplaySetting />);
    await act(async () => {});
    expect(status).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: 'aiVirtualDisplay.start' }) as HTMLButtonElement).disabled).toBe(true);

    current = linuxReady;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(status).toHaveBeenCalledTimes(2);
    expect((screen.getByRole('button', { name: 'aiVirtualDisplay.start' }) as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(status).toHaveBeenCalledTimes(3);

    view.unmount();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('registers aiVirtualDisplay settings search outside cloud-only and myDevices opt-in gates', () => {
    const entry = remoteControlSettings.aiVirtualDisplay;
    expect(entry.sectionKey).toBe('settings.sections.remoteControl');
    expect('isVisible' in entry).toBe(false);
    expect('fallbackTargetId' in entry).toBe(false);
  });
});
