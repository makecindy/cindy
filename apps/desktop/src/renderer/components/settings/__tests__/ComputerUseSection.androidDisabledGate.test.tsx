// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

import { ComputerUseSection } from '../ComputerUseSection';

function installElectronApi(options: { androidEnabled: boolean }) {
  const androidStatus = vi.fn(async () => ({
    adb_available: true,
    adb_path: '/sdk/platform-tools/adb',
    adb_path_source: 'sdk',
    version: 'Android Debug Bridge version 1.0.41',
    devices: [],
    default_device_serial: null,
    configured_default_device_serial: null,
    issue: 'NO_DEVICE',
    error: null,
  }));
  const androidPrepareAdb = vi.fn(async () => ({ status: 'ready', source: 'sdk' }));
  const androidGetConfig = vi.fn(async () => ({
    value: { defaultDeviceSerial: null, adbPathOverride: null },
  }));
  const pluginsGetState = vi.fn(async (pluginId: string) => ({
    pluginId,
    effectiveEnabled: pluginId === 'android' ? options.androidEnabled : false,
  }));

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'win32',
      openExternal: vi.fn(async () => ({ success: true })),
      maker: {
        plugins: {
          getState: pluginsGetState,
          setEnabled: vi.fn(async () => ({ codexMcpRefreshed: true })),
          setProjectEnabled: vi.fn(),
        },
        browser: {
          status: vi.fn(async () => ({
            detected: false,
            browserKind: null,
            executablePath: null,
          })),
        },
        computer: {
          status: vi.fn(async () => ({
            installed: false,
            executablePath: null,
            version: null,
            daemonRunning: false,
            installCommand: 'noop',
            docsUrl: 'https://example.invalid/docs',
          })),
          checkUpdate: vi.fn(async () => ({ updateAvailable: false, updating: false })),
          onPermissionGuideStatusChanged: vi.fn(() => () => {}),
          onPermissionGuideCancelled: vi.fn(() => () => {}),
          onUpdateProgress: vi.fn(() => () => {}),
          cancelPermissionGrant: vi.fn(async () => {}),
        },
        android: {
          getConfig: androidGetConfig,
          status: androidStatus,
          prepareAdb: androidPrepareAdb,
          setDefaultDevice: vi.fn(),
          setAdbPath: vi.fn(),
        },
      },
    } as unknown as Window['electronAPI'],
  });

  return { androidStatus, androidPrepareAdb, androidGetConfig, pluginsGetState };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
  vi.clearAllMocks();
});

describe('ComputerUseSection android disabled gate (#1806)', () => {
  it('does not probe adb on mount while the android plugin is disabled', async () => {
    const api = installElectronApi({ androidEnabled: false });

    render(<ComputerUseSection scope={{ kind: 'project', workingDir: '/repo' }} />);

    await waitFor(() => {
      expect(api.pluginsGetState).toHaveBeenCalledWith('android');
    });
    await waitFor(() => {
      expect(
        screen.getByText('settings.computerUse.android.status.disabled'),
      ).toBeTruthy();
    });

    expect(api.androidStatus).not.toHaveBeenCalled();
    expect(api.androidPrepareAdb).not.toHaveBeenCalled();
    expect(api.androidGetConfig).toHaveBeenCalled();
  });

  it('keeps prepareAdb → status probing on mount when the android plugin is enabled', async () => {
    const api = installElectronApi({ androidEnabled: true });

    render(<ComputerUseSection scope={{ kind: 'project', workingDir: '/repo' }} />);

    await waitFor(() => {
      expect(api.androidStatus).toHaveBeenCalledOnce();
    });
    expect(api.androidPrepareAdb).toHaveBeenCalledOnce();
    const prepareOrder = api.androidPrepareAdb.mock.invocationCallOrder[0]!;
    const statusOrder = api.androidStatus.mock.invocationCallOrder[0]!;
    expect(prepareOrder).toBeLessThan(statusOrder);
    expect(
      screen.queryByText('settings.computerUse.android.status.disabled'),
    ).toBeNull();
  });

  it('clears the stale probe result when the android plugin is toggled off', async () => {
    const api = installElectronApi({ androidEnabled: true });

    render(<ComputerUseSection scope={{ kind: 'project', workingDir: '/repo' }} />);

    await waitFor(() => {
      expect(api.androidStatus).toHaveBeenCalledOnce();
    });

    fireEvent.click(
      screen.getByRole('switch', { name: 'settings.computerUse.android.toggleAria' }),
    );

    await waitFor(() => {
      expect(
        screen.getByText('settings.computerUse.android.status.disabled'),
      ).toBeTruthy();
    });
    expect(api.androidStatus).toHaveBeenCalledOnce();
    expect(api.androidPrepareAdb).toHaveBeenCalledOnce();
  });
});
