// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserBackendHealth } from '../../../../shared/browserBackend';
import { readComputerStatusForSettings } from '../../../../main/maker-ipc/computerStatusHandler';

const api = vi.hoisted(() => ({
  getPluginState: vi.fn(),
  setPluginEnabled: vi.fn(),
  getBrowserStatus: vi.fn(),
  getComputerStatus: vi.fn(),
  getAndroidConfig: vi.fn(),
  getAndroidStatus: vi.fn(),
  getBackendState: vi.fn(),
  getBackendHealth: vi.fn(),
  setBackendKind: vi.fn(),
  pickCustomBrowser: vi.fn(),
  resetCustomBrowser: vi.fn(),
  recoverBackend: vi.fn(),
  openForLogin: vi.fn(),
  warningToast: vi.fn(),
  successToast: vi.fn(),
  errorToast: vi.fn(),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { warning: api.warningToast, success: api.successToast, error: api.errorToast },
}));

import { ComputerUseSection } from '../ComputerUseSection';
import { makePluginUsableInPlace } from '@/features/plugin/lib/pluginInPlace';
import { getLastWorkingDir, setLastWorkingDir, subscribeToLastWorkingDir, useLastLocalWorkingDir } from '@/state/lastWorkingDir';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const computerUnavailable: ComputerDriverStatus = {
  installed: false,
  executablePath: null,
  version: null,
  daemonRunning: false,
  installCommand: 'install cua-driver',
  docsUrl: 'https://cua.ai/docs/cua-driver',
};

const androidUnavailable: AndroidStatusSummary = {
  adb_available: false,
  adb_path: null,
  version: null,
  devices: [],
  issue: 'ADB_NOT_FOUND',
};

beforeEach(() => {
  vi.resetAllMocks();
  api.getPluginState.mockImplementation(async (id: string) => ({
    effectiveEnabled: id === 'browser',
  }));
  api.setPluginEnabled.mockResolvedValue({ codexMcpRefreshed: true });
  api.getBrowserStatus.mockResolvedValue({
    detected: false,
    browserKind: null,
    executablePath: null,
  });
  api.getComputerStatus.mockResolvedValue(computerUnavailable);
  api.getAndroidConfig.mockResolvedValue({
    value: { defaultDeviceSerial: null, adbPathOverride: null },
    defaults: { defaultDeviceSerial: null, adbPathOverride: null },
    isCustomized: false,
    customizedKeys: [],
  });
  api.getAndroidStatus.mockResolvedValue(androidUnavailable);
  api.getBackendState.mockResolvedValue({ active: 'rsb-webview' });
  api.setBackendKind.mockImplementation(async (kind: 'external' | 'rsb-webview' | 'user-browser') => ({
    active: kind,
  }));
  api.recoverBackend.mockResolvedValue({
    ok: true,
    health: { active: 'rsb-webview', status: 'ready', canRecover: true },
  });

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      openExternal: vi.fn().mockResolvedValue({ success: true }),
      maker: {
        plugins: {
          getState: api.getPluginState,
          setEnabled: api.setPluginEnabled,
          setProjectEnabled: vi.fn(),
        },
        browser: {
          status: api.getBrowserStatus,
          openForLogin: api.openForLogin,
        },
        computer: {
          status: api.getComputerStatus,
          cancelPermissionGrant: vi.fn().mockResolvedValue({ cancelled: true }),
          onPermissionGuideStatusChanged: vi.fn(() => () => undefined),
          onPermissionGuideCancelled: vi.fn(() => () => undefined),
          onUpdateProgress: vi.fn(() => () => undefined),
          checkUpdate: vi.fn(),
        },
        android: {
          getConfig: api.getAndroidConfig,
          status: api.getAndroidStatus,
          prepareAdb: vi.fn(),
        },
      },
      browserBackend: {
        getState: api.getBackendState,
        getHealth: api.getBackendHealth,
        setKind: api.setBackendKind,
        pickCustomBrowser: api.pickCustomBrowser,
        resetCustomBrowser: api.resetCustomBrowser,
        recover: api.recoverBackend,
        setUseRealProfile: vi.fn(async (enabled: boolean) => ({ ok: true, enabled })),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ComputerUseSection browser backend health loading', () => {
  it('shows the local default and never writes a remote project path through local IPC', async () => {
    function AutomationSettings({ remote }: { remote: boolean }) {
      useLastLocalWorkingDir(true, remote
        ? { workspaceKind: 'project', workingDir: '/Users/example/Code/remote', deviceLinkDeviceId: 'peer-mac' }
        : { workspaceKind: 'project', workingDir: 'D:/projects/local' });
      const workingDir = useSyncExternalStore(subscribeToLastWorkingDir, getLastWorkingDir);
      return <ComputerUseSection workingDir={workingDir ?? undefined} />;
    }

    try {
      const { rerender, unmount } = render(<AutomationSettings remote={false} />);
      const toggle = screen.getByRole<HTMLButtonElement>('switch', {
        name: 'settings.computerUse.browser.toggleAria',
      });
      await waitFor(() => expect(toggle.disabled).toBe(false));
      expect(api.getPluginState).toHaveBeenLastCalledWith('browser', 'D:/projects/local');
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
      const setProjectEnabled = vi.mocked(window.electronAPI.maker.plugins.setProjectEnabled);
      expect(setProjectEnabled).toHaveBeenCalledExactlyOnceWith('D:/projects/local', 'browser', false);
      expect(api.setPluginEnabled).not.toHaveBeenCalled();

      rerender(<AutomationSettings remote />);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
      expect(api.getPluginState).toHaveBeenLastCalledWith('browser', undefined);
      expect(api.getPluginState).not.toHaveBeenCalledWith('browser', '/Users/example/Code/remote');
      expect(screen.getByText(/settings\.computerUse\.browser\.userDefaultScopeHint/)).toBeTruthy();
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
      expect(api.setPluginEnabled).toHaveBeenCalledExactlyOnceWith('browser', false);
      expect(setProjectEnabled).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      cleanup();
      setLastWorkingDir(null);
    }
  });

  it('keeps Automation usable while browser availability is pending', async () => {
    const initialBrowser = deferred<BrowserAvailability>();
    api.getBrowserStatus.mockReturnValueOnce(initialBrowser.promise);
    api.getBackendState.mockResolvedValue({ active: 'external' });
    render(<ComputerUseSection workingDir="/tmp/project" />);
    expect(await screen.findByText('settings.computerUse.title')).toBeTruthy();
    expect(await screen.findByText('settings.computerUse.android.title')).toBeTruthy();
    expect(screen.getByText('settings.computerUse.configurationRead.loading')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.notDetected')).toBeNull();
    expect(screen.queryByText('settings.computerUse.browser.download')).toBeNull();
    expect(screen.queryByText('settings.computerUse.browser.openForLogin')).toBeNull();
    expect((screen.getByRole('radio', {
      name: 'settings.computerUse.browserBackend.rsbWebview.title',
    }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { initialBrowser.resolve({
      detected: true, browserKind: 'chrome', executablePath: '/test/chrome',
    }); });
    expect(await screen.findByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.configurationRead.loading')).toBeNull();
  });

  it('offers the picker without auto-detection and restores detection after clearing a stale selection', async () => {
    api.getBackendState.mockResolvedValue({ active: 'external', useRealProfile: false });
    const executablePath = '/fixture/Chromium.app';
    api.pickCustomBrowser.mockResolvedValue({
      canceled: false,
      state: { active: 'external', useRealProfile: false, customBrowser: { executablePath } },
    });
    api.resetCustomBrowser.mockImplementation(async () => {
      api.getBrowserStatus.mockResolvedValue({ detected: true, browserKind: 'chrome', executablePath: '/fixture/default' });
      return { active: 'external', useRealProfile: false };
    });
    render(<ComputerUseSection workingDir="/tmp/project" />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.computerUse.customBrowser.choose' }));
    expect(await screen.findByText(executablePath)).toBeTruthy();
    expect(await screen.findByText('settings.computerUse.customBrowser.invalid')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.computerUse.browser.download' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.computerUse.customBrowser.reset' }));
    expect(await screen.findByRole('button', { name: 'settings.computerUse.browser.openForLogin' })).toBeTruthy();
    expect(screen.queryByText(executablePath)).toBeNull();
    expect(screen.getByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeTruthy();
  });

  it('does not show or use a local choice when Host owns automation', async () => {
    window.electronAPI.hostClientMode = true;
    const executablePath = '/fixture/Local Chromium.app';
    api.getBackendState.mockResolvedValue({ active: 'external', useRealProfile: true, customBrowser: { executablePath } });
    api.getBrowserStatus.mockResolvedValue({ detected: true, browserKind: 'chrome', executablePath: '/fixture/host-chrome' });
    render(<ComputerUseSection workingDir="/tmp/project" />);
    expect(await screen.findByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'settings.computerUse.browser.openForLogin' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.computerUse.customBrowser.choose' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.computerUse.customBrowser.reset' })).toBeNull();
    expect(screen.queryByText(executablePath)).toBeNull();
  });

  it.each(['browser', 'computer', 'availability', 'backend'])(
    'keeps other settings usable while %s configuration never returns',
    async (pending) => {
      const never = new Promise<never>(() => {});
      if (pending === 'availability') api.getBrowserStatus.mockReturnValue(never);
      else if (pending === 'backend') api.getBackendState.mockReturnValue(never);
      else
        api.getPluginState.mockImplementation(async (id: string) =>
          id === pending ? never : { effectiveEnabled: id === 'browser' },
        );

      await act(async () => {
        render(<ComputerUseSection workingDir="/tmp/project" />);
      });

      expect(screen.getByText('settings.computerUse.title')).toBeTruthy();
      expect(screen.getByText('settings.computerUse.android.title')).toBeTruthy();
      const browserSwitch = screen.getByRole('switch', {
        name: 'settings.computerUse.browser.toggleAria',
      }) as HTMLButtonElement;
      expect(browserSwitch.disabled).toBe(pending === 'browser');
      expect(
        (
          screen.getByRole('switch', {
            name: 'settings.computerUse.android.toggleAria',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      if (pending !== 'backend') {
        expect(
          screen.getByRole('radio', {
            name: 'settings.computerUse.browserBackend.rsbWebview.title',
          }),
        ).toBeTruthy();
      }
    },
  );

  it('automatically recovers a failed read without presenting a default as persisted state', async () => {
    vi.useFakeTimers();
    let failed = false;
    api.getPluginState.mockImplementation((id: string) => {
      if (id === 'browser' && !failed) {
        failed = true;
        throw new Error('bridge unavailable');
      }
      return Promise.resolve({ effectiveEnabled: id === 'browser' });
    });
    await act(async () => {
      render(<ComputerUseSection workingDir="/tmp/project" />);
    });
    const toggle = screen.getByRole('switch', {
      name: 'settings.computerUse.browser.toggleAria',
    }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(screen.getByText('settings.computerUse.configurationRead.retrying')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('settings.computerUse.configurationRead.retrying')).toBeNull();
  });

  it('bounds timeout retries, allows manual recovery, and ignores a late timed-out result', async () => {
    vi.useFakeTimers();
    const initialDetection = deferred<BrowserAvailability>();
    api.getBackendState.mockResolvedValue({ active: 'external' });
    api.getBrowserStatus.mockReturnValue(initialDetection.promise);
    await act(async () => {
      render(<ComputerUseSection workingDir="/tmp/project" />);
    });
    expect(screen.queryByText('settings.computerUse.browser.notDetected')).toBeNull();
    expect(screen.queryByText('settings.computerUse.browser.download')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });
    expect(screen.getByText('settings.computerUse.configurationRead.error')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
    expect(
      (
        screen.getByRole('switch', {
          name: 'settings.computerUse.browser.toggleAria',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);

    api.getBrowserStatus.mockResolvedValue({
      detected: true,
      browserKind: 'chrome',
      executablePath: '/chrome',
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'settings.computerUse.configurationRead.retry' }),
      );
    });
    expect(screen.getByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    await act(async () => {
      initialDetection.resolve({ detected: false, browserKind: null, executablePath: null });
    });
    expect(screen.getByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.download')).toBeNull();
  });

  it('ignores the previous project read after switching projects', async () => {
    const previous = deferred<{ effectiveEnabled: boolean }>();
    api.getPluginState.mockImplementation(async (id: string, directory?: string) =>
      id === 'browser' && directory === '/tmp/previous'
        ? previous.promise
        : { effectiveEnabled: false },
    );
    const { rerender } = render(<ComputerUseSection workingDir="/tmp/previous" />);
    await act(async () => {
      rerender(<ComputerUseSection workingDir="/tmp/current" />);
    });
    const toggle = screen.getByRole('switch', {
      name: 'settings.computerUse.browser.toggleAria',
    }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      previous.resolve({ effectiveEnabled: true });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('keeps the current project read alive when a previous project save completes', async () => {
    const save = deferred<void>();
    const current = deferred<{ effectiveEnabled: boolean }>();
    vi.mocked(window.electronAPI.maker.plugins.setProjectEnabled).mockReturnValue(save.promise);
    api.getPluginState.mockImplementation(async (id: string, directory?: string) =>
      id === 'browser' && directory === '/tmp/current'
        ? current.promise
        : { effectiveEnabled: id === 'browser' },
    );
    const { rerender } = render(<ComputerUseSection workingDir="/tmp/previous" />);
    const toggle = (await screen.findByRole('switch', {
      name: 'settings.computerUse.browser.toggleAria',
    })) as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await act(async () => {
      rerender(<ComputerUseSection workingDir="/tmp/current" />);
    });
    await act(async () => {
      save.resolve();
    });
    expect(toggle.disabled).toBe(true);
    await act(async () => {
      current.resolve({ effectiveEnabled: true });
    });
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('cancels pending recovery when the panel is closed', async () => {
    vi.useFakeTimers();
    api.getBackendState.mockRejectedValue(new Error('unavailable'));
    const { unmount } = render(<ComputerUseSection workingDir="/tmp/project" />);
    await act(async () => {});
    expect(screen.getByText('settings.computerUse.configurationRead.retrying')).toBeTruthy();
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.getBackendState).toHaveBeenCalledTimes(1);
  });

  it('renders other settings while computer permission detection is pending', async () => {
    const initialComputer = deferred<ComputerDriverStatus>();
    api.getComputerStatus.mockReturnValueOnce(initialComputer.promise);
    const { rerender } = render(<ComputerUseSection workingDir="/tmp/project" />);

    expect(await screen.findByText('settings.computerUse.title')).toBeTruthy();
    expect(await screen.findByText('settings.computerUse.android.title')).toBeTruthy();
    const computerToggle = await screen.findByRole('switch', {
      name: 'settings.computerUse.directControl.toggleAria',
    });
    expect((computerToggle as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText('settings.computerUse.directControl.update.readingVersion'),
    ).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.directControl.notDetected')).toBeNull();
    expect(api.getComputerStatus).toHaveBeenCalledWith({
      refreshPermissionGuide: false,
      forcePermissionProbe: true,
      bypassPermissionProbeCache: true,
      passivePermissionProbeOnly: true,
    });

    fireEvent.click(
      await screen.findByRole('radio', {
        name: 'settings.computerUse.browserBackend.external.title',
      }),
    );
    await waitFor(() => expect(api.setBackendKind).toHaveBeenCalledWith('external'));
    rerender(<ComputerUseSection workingDir="/tmp/other-project" />);
    expect(api.getComputerStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      initialComputer.resolve(computerUnavailable);
    });
    expect((computerToggle as HTMLButtonElement).disabled).toBe(false);
    expect(
      screen.queryByText('settings.computerUse.directControl.update.readingVersion'),
    ).toBeNull();
  });

  it('settles a failed computer probe without hiding the settings', async () => {
    api.getComputerStatus.mockRejectedValueOnce(new Error('probe failed'));
    await act(async () => {
      render(<ComputerUseSection workingDir="/tmp/project" />);
    });
    expect(await screen.findByText('settings.computerUse.title')).toBeTruthy();
    expect(
      screen.queryByText('settings.computerUse.directControl.update.readingVersion'),
    ).toBeNull();
    expect(
      (
        screen.getByRole('switch', {
          name: 'settings.computerUse.directControl.toggleAria',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it('preserves a newer native status when the initial probe returns late', async () => {
    const initialComputer = deferred<ComputerDriverStatus>();
    const broadcast = vi.fn((status: ComputerDriverStatus) => {
      vi.mocked(window.electronAPI.maker.computer.onPermissionGuideStatusChanged).mock.calls.at(
        -1,
      )![0](status);
    });
    api.getComputerStatus.mockImplementationOnce((options) =>
      readComputerStatusForSettings(options, {
        getStatus: () => initialComputer.promise,
        refreshPermissionGuide: broadcast,
      }),
    );
    vi.mocked(window.electronAPI.maker.computer.checkUpdate).mockResolvedValue({
      currentVersion: '0.12.2',
      latestVersion: null,
      updateAvailable: false,
      updating: false,
    });
    render(<ComputerUseSection workingDir="/tmp/project" />);
    await screen.findByText('settings.computerUse.title');
    const onStatus = vi
      .mocked(window.electronAPI.maker.computer.onPermissionGuideStatusChanged)
      .mock.calls.at(-1)![0];
    await act(async () => {
      onStatus({ ...computerUnavailable, installed: true, version: '0.12.2' });
    });
    expect(screen.getByText('settings.computerUse.directControl.status.version')).toBeTruthy();
    await act(async () => {
      initialComputer.resolve(computerUnavailable);
    });
    expect(broadcast).not.toHaveBeenCalled();
    expect(screen.getByText('settings.computerUse.directControl.status.version')).toBeTruthy();
  });

  it('keeps optional copy diagnostics out of user-facing launch notifications', async () => {
    api.getBackendState.mockResolvedValue({ active: 'external' });
    api.getBackendHealth.mockResolvedValue({
      active: 'external',
      status: 'ready',
      canRecover: false,
    });
    api.getBrowserStatus.mockResolvedValue({
      detected: true,
      browserKind: 'chrome',
      executablePath: '/chrome',
    });
    api.openForLogin.mockResolvedValue({
      launched: true,
      warnings: [
        { database: 'Login Data', reason: 'locked' },
        { database: 'Login Data For Account', reason: 'locked' },
        { database: 'Web Data', reason: 'permission-denied' },
      ],
    });
    render(<ComputerUseSection workingDir="/tmp/project" />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.computerUse.browser.openForLogin' }),
    );
    await waitFor(() =>
      expect(api.successToast).toHaveBeenCalledWith(
        'settings.computerUse.browser.toast.openedForLogin',
      ),
    );
    expect(api.warningToast).not.toHaveBeenCalled();
    expect(api.errorToast).not.toHaveBeenCalled();
  });

  it('renders the Automation settings while the recoverable health probe is still pending', async () => {
    const initialHealth = deferred<BrowserBackendHealth>();
    api.getBackendHealth.mockReturnValueOnce(initialHealth.promise);

    render(<ComputerUseSection workingDir="/tmp/project" />);

    expect(await screen.findByText('settings.computerUse.title')).toBeTruthy();
    expect(
      await screen.findByRole('radio', {
        name: 'settings.computerUse.browserBackend.rsbWebview.title',
      }),
    ).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => {
      initialHealth.resolve({
        active: 'rsb-webview',
        status: 'ready',
        canRecover: true,
      });
      await initialHealth.promise;
    });

    expect((await screen.findByRole('status')).textContent).toContain(
      'settings.computerUse.browserBackend.health.ready',
    );
  });

  it('does not let a late initial health result overwrite a newer backend selection', async () => {
    const initialHealth = deferred<BrowserBackendHealth>();
    api.getBackendHealth
      .mockReturnValueOnce(initialHealth.promise)
      .mockResolvedValueOnce({ active: 'external', status: 'ready', canRecover: false })
      .mockResolvedValueOnce({ active: 'rsb-webview', status: 'ready', canRecover: true });

    render(<ComputerUseSection workingDir="/tmp/project" />);

    fireEvent.click(
      await screen.findByRole('radio', {
        name: 'settings.computerUse.browserBackend.external.title',
      }),
    );
    await waitFor(() => expect(api.setBackendKind).toHaveBeenCalledWith('external'));
    await waitFor(() =>
      expect(
        screen
          .getByRole('radio', {
            name: 'settings.computerUse.browserBackend.external.title',
          })
          .getAttribute('aria-checked'),
      ).toBe('true'),
    );

    fireEvent.click(
      screen.getByRole('radio', {
        name: 'settings.computerUse.browserBackend.rsbWebview.title',
      }),
    );
    await waitFor(() => expect(api.setBackendKind).toHaveBeenCalledWith('rsb-webview'));
    expect((await screen.findByRole('status')).textContent).toContain(
      'settings.computerUse.browserBackend.health.ready',
    );

    await act(async () => {
      initialHealth.resolve({
        active: 'rsb-webview',
        status: 'error',
        canRecover: true,
        reason: 'disposing',
      });
      await initialHealth.promise;
    });

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain(
      'settings.computerUse.browserBackend.health.ready',
    );
  });

  it('installs the My browser plugin from settings and moves on to the extension step', async () => {
    const detail = {
      pluginId: 'market-opaque-id', ghostId: 'my-browser', namespace: null,
      releaseId: 'release-1',
      manifest: { id: 'my-browser' },
      installState: 'not-installed',
    };
    const lookup = vi.fn().mockResolvedValue({
      items: [
        { ...detail, pluginId: 'organization-copy', namespace: 'acme' },
        detail,
      ],
    });
    const marketDetail = vi.fn().mockResolvedValue(detail);
    const install = vi.fn().mockResolvedValue({ ghost: { manifest: { name: 'Cindy Chrome' } } });
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [] }), onChanged: () => () => {} },
      pluginMarket: { lookup, detail: marketDetail, install },
    });
    api.getBackendState.mockResolvedValue({ active: 'user-browser' });
    api.getBackendHealth
      .mockResolvedValueOnce({ active: 'user-browser', status: 'error', reason: 'plugin-missing', canRecover: false })
      .mockResolvedValue({
        active: 'user-browser',
        status: 'error',
        reason: 'extension-disconnected',
        canRecover: false,
      });

    render(<ComputerUseSection workingDir="/tmp/project" />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.computerUse.browserBackend.userBrowserSetup.installPlugin',
      }),
    );

    expect(
      await screen.findByText('settings.computerUse.browserBackend.userBrowserSetup.connectExtensionTitle'),
    ).toBeTruthy();
    expect(install).toHaveBeenCalledWith('market-opaque-id', {
      expectedReleaseId: 'release-1',
      installSource: 'computer_use_guide',
      expectedManifest: { id: 'my-browser' },
      allowSourceReplacement: false,
    });
    expect(api.successToast).toHaveBeenCalledWith('settings.ghosts.toast.installed');
  });

  it.each([undefined, 'known-market-id'])('opens plugin settings on incomplete sources (market %s)', async (marketPluginId) => {
    const install = vi.fn();
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [] }), onChanged: () => () => {} },
      pluginMarket: { lookup: vi.fn(async () => ({
        items: [], unavailableReason: null, unavailableCustomSourceNames: ['offline-source'],
      })), install },
    });
    expect(await makePluginUsableInPlace({ ghostId: 'my-browser', namespace: null, marketPluginId }))
      .toEqual({ status: 'page', route: marketPluginId ? '/plugins?market=known-market-id' : '/plugins' });
    expect(install).not.toHaveBeenCalled();
  });

  it('shows the login copy switch only on the standalone browser', async () => {
    api.getBackendHealth.mockResolvedValue({ active: 'user-browser', status: 'ready', canRecover: false });
    api.getBackendState.mockResolvedValue({ active: 'user-browser', useRealProfile: true });
    const first = render(<ComputerUseSection workingDir="/tmp/project" />);
    await screen.findByRole('radio', { name: 'settings.computerUse.browserBackend.userBrowser.title' });
    expect(screen.queryByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeNull();
    first.unmount();

    api.getBackendHealth.mockResolvedValue({ active: 'rsb-webview', status: 'ready', canRecover: false });
    api.getBackendState.mockResolvedValue({ active: 'rsb-webview', useRealProfile: true });
    const second = render(<ComputerUseSection workingDir="/tmp/project" />);
    await screen.findByRole('radio', { name: 'settings.computerUse.browserBackend.userBrowser.title' });
    expect(screen.queryByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeNull();
    second.unmount();

    api.getBackendHealth.mockResolvedValue({ active: 'external', status: 'ready', canRecover: false });
    api.getBackendState.mockResolvedValue({ active: 'external', useRealProfile: true });
    render(<ComputerUseSection workingDir="/tmp/project" />);
    expect(
      await screen.findByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' }),
    ).toBeTruthy();
  });

  it('offers the store as an optional action when the extension is disconnected', async () => {
    const openExtensionStore = vi.fn().mockResolvedValue({ ok: true });
    Object.assign(window.electronAPI.browserBackend, { openExtensionStore });
    api.getBackendState.mockResolvedValue({ active: 'user-browser' });
    api.getBackendHealth.mockResolvedValue({
      active: 'user-browser',
      status: 'error',
      reason: 'extension-disconnected',
      canRecover: false,
    });

    render(<ComputerUseSection workingDir="/tmp/project" />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.computerUse.browserBackend.userBrowserSetup.openExtensionStore',
      }),
    );

    await waitFor(() => expect(openExtensionStore).toHaveBeenCalledTimes(1));
    expect(api.successToast).toHaveBeenCalledWith(
      'settings.computerUse.browserBackend.userBrowserSetup.storeOpened',
    );
    expect(screen.getByText('settings.computerUse.browserBackend.userBrowserSetup.connectExtensionTitle')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browserBackend.userBrowserSetup.installExtensionTitle')).toBeNull();
  });

  it('asks for Chrome first when no browser for My browser is installed', async () => {
    const openExtensionStore = vi.fn().mockResolvedValue({ ok: true });
    Object.assign(window.electronAPI.browserBackend, { openExtensionStore });
    api.getBackendState.mockResolvedValue({ active: 'user-browser' });
    api.getBackendHealth.mockResolvedValue({
      active: 'user-browser',
      status: 'error',
      reason: 'browser-missing',
      canRecover: false,
    });

    render(<ComputerUseSection workingDir="/tmp/project" />);
    expect(
      await screen.findByText('settings.computerUse.browserBackend.userBrowserSetup.installBrowserTitle'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.computerUse.browser.download' }));

    expect(window.electronAPI.openExternal).toHaveBeenCalledWith('https://www.google.com/chrome/');
    expect(openExtensionStore).not.toHaveBeenCalled();
  });

  it('shows Snap browser guidance with sidebar-switch and native-download actions', async () => {
    api.getBackendState.mockResolvedValue({ active: 'external' });
    api.getBrowserStatus.mockResolvedValue({
      detected: true,
      browserKind: 'chromium',
      executablePath: '/snap/bin/chromium',
      snapPackaged: true,
    });

    render(<ComputerUseSection workingDir="/tmp/project" />);

    expect(await screen.findByText('settings.computerUse.browser.snapDetected')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.openForLogin')).toBeNull();
    expect(screen.queryByText('settings.computerUse.browser.openForLoginHint')).toBeNull();

    const downloadBtn = screen.getByRole('button', {
      name: 'settings.computerUse.browser.download',
    });
    fireEvent.click(downloadBtn);
    expect(window.electronAPI.openExternal).toHaveBeenCalledWith('https://www.google.com/chrome/');

    const switchBtn = screen.getByRole('button', {
      name: 'settings.computerUse.browser.switchToSidebarBrowser',
    });
    fireEvent.click(switchBtn);
    await waitFor(() => expect(api.setBackendKind).toHaveBeenCalledWith('rsb-webview'));
  });

  it('refreshes browser availability after toggling real-profile mode so native Edge restores the login entry', async () => {
    api.getBackendState.mockResolvedValue({ active: 'external', useRealProfile: false });
    api.getBrowserStatus
      .mockResolvedValueOnce({
        detected: true,
        browserKind: 'brave',
        executablePath: '/snap/bin/brave',
        snapPackaged: true,
      })
      .mockResolvedValueOnce({
        detected: true,
        browserKind: 'edge',
        executablePath: '/usr/bin/microsoft-edge',
      });

    render(<ComputerUseSection workingDir="/tmp/project" />);

    expect(await screen.findByText('settings.computerUse.browser.snapDetected')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.openForLogin')).toBeNull();

    const realProfileSwitch = screen.getByRole('switch', {
      name: 'settings.computerUse.realProfile.toggleAria',
    });
    fireEvent.click(realProfileSwitch);

    expect(await screen.findByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.snapDetected')).toBeNull();
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
  });

  it('refreshes Snap browser availability when returning to the settings window after installing a native browser', async () => {
    api.getBackendState.mockResolvedValue({ active: 'external', useRealProfile: false });
    const recheck = deferred<BrowserAvailability>();
    api.getBrowserStatus
      .mockResolvedValueOnce({
        detected: true,
        browserKind: 'chromium',
        executablePath: '/snap/bin/chromium',
        snapPackaged: true,
      })
      .mockReturnValueOnce(recheck.promise);

    render(<ComputerUseSection workingDir="/tmp/project" />);

    expect(await screen.findByText('settings.computerUse.browser.snapDetected')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.openForLogin')).toBeNull();
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText('settings.computerUse.browser.snapDetected')).toBeTruthy();

    await act(async () => {
      recheck.resolve({
        detected: true,
        browserKind: 'chrome',
        executablePath: '/usr/bin/google-chrome',
      });
    });

    expect(await screen.findByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.snapDetected')).toBeNull();

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
  });

  it('waits for activation and ignores an earlier standalone detection after a round trip', async () => {
    const previous = deferred<BrowserAvailability>();
    const activation = deferred<{ active: 'external' }>();
    const profile = { name: 'settings.computerUse.realProfile.toggleAria' };
    api.getBackendState.mockResolvedValue({ active: 'external' });
    api.getBrowserStatus.mockReturnValueOnce(previous.promise).mockResolvedValue({
      detected: true, browserKind: 'chrome', executablePath: '/chrome',
    });
    await act(async () => { render(<ComputerUseSection />); });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.userBrowser.title' }));
    });
    api.setBackendKind.mockReturnValueOnce(activation.promise);
    fireEvent.click(screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.external.title' }));
    expect(api.setBackendKind).toHaveBeenLastCalledWith('external');
    expect(screen.queryByRole('switch', profile)).toBeNull();
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(1);

    await act(async () => { activation.resolve({ active: 'external' }); });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    await act(async () => {
      previous.resolve({ detected: false, browserKind: null, executablePath: null });
    });
    expect(screen.queryByText('settings.computerUse.browser.download')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('switch', profile)); });
    expect(window.electronAPI.browserBackend.setUseRealProfile).toHaveBeenCalledWith(true);
  });

  it('does not probe an unconfirmed backend and follows the returned mode after a retry', async () => {
    api.setBackendKind.mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce({ active: 'user-browser' });
    await act(async () => { render(<ComputerUseSection />); });
    const external = screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.external.title' });
    await act(async () => { fireEvent.click(external); });
    expect(api.errorToast).toHaveBeenCalledWith('settings.computerUse.browserBackend.toggleFailed');
    expect(screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.rsbWebview.title' })
      .getAttribute('aria-checked')).toBe('true');
    await act(async () => { fireEvent.click(external); });
    expect(screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.userBrowser.title' })
      .getAttribute('aria-checked')).toBe('true');
    expect(api.getBrowserStatus).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(external); });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByText('settings.computerUse.browser.notDetected')).toBeTruthy();
  });

  it('suspends standalone actions during departure and restores them if saving fails', async () => {
    const departure = deferred<void>();
    api.getBackendState.mockResolvedValue({ active: 'external' });
    api.getBrowserStatus.mockResolvedValue({ detected: true, browserKind: 'chrome', executablePath: '/chrome' });
    api.setBackendKind.mockImplementationOnce(async () => {
      await departure.promise;
      throw new Error('save failed');
    });
    await act(async () => { render(<ComputerUseSection />); });
    fireEvent.click(screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.rsbWebview.title' }));
    expect(screen.queryByText('settings.computerUse.browser.openForLogin')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeNull();
    await act(async () => { departure.resolve(); });
    expect(screen.getByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' })).toBeTruthy();
  });

  it.each([
    ['STOP_FAILED', 'stopFailed'],
    ['BROWSER_STATUS_UNAVAILABLE', 'statusUnavailable'],
  ])('keeps the profile unchanged and reports %s when saving fails', async (code, toast) => {
    const stop = deferred<void>();
    api.getBackendState.mockResolvedValue({ active: 'external' });
    api.getBrowserStatus.mockResolvedValue({ detected: true, browserKind: 'chrome', executablePath: '/chrome' });
    vi.mocked(window.electronAPI.browserBackend.setUseRealProfile).mockImplementationOnce(async () => {
      await stop.promise;
      throw new Error(`[${code}] save failed`);
    });
    await act(async () => { render(<ComputerUseSection />); });
    const profile = screen.getByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' });
    const sidebar = screen.getByRole('radio', {
      name: 'settings.computerUse.browserBackend.rsbWebview.title',
    }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(profile); });
    expect(sidebar.disabled).toBe(true);
    expect((screen.getByText('settings.computerUse.browser.openForLogin') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { stop.resolve(); });
    expect(api.errorToast).toHaveBeenCalledWith(`settings.computerUse.browser.toast.${toast}`);
    expect(profile.getAttribute('aria-checked')).toBe('false');
    expect(sidebar.disabled).toBe(false);
  });

  it('offers retry instead of installation when the browser service fails after activation', async () => {
    vi.useFakeTimers();
    api.getBrowserStatus.mockRejectedValue(new Error('BROWSER_RUNTIME_UNAVAILABLE'));
    await act(async () => { render(<ComputerUseSection />); });
    await act(async () => {
      fireEvent.click(screen.getByRole('radio', { name: 'settings.computerUse.browserBackend.external.title' }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText('settings.computerUse.browser.download')).toBeNull();
    const profile = screen.getByRole('switch', { name: 'settings.computerUse.realProfile.toggleAria' }) as HTMLButtonElement;
    expect(profile.disabled).toBe(true);
    api.getBrowserStatus.mockResolvedValue({ detected: true, browserKind: 'chrome', executablePath: '/chrome' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.computerUse.configurationRead.retry' }));
    });
    expect(screen.getByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(profile.disabled).toBe(false);
  });

  it('re-probes stale Snap availability when switching back to the standalone browser', async () => {
    api.getBackendState.mockResolvedValue({ active: 'external', useRealProfile: false });
    api.getBrowserStatus
      .mockResolvedValueOnce({
        detected: true,
        browserKind: 'chromium',
        executablePath: '/snap/bin/chromium',
        snapPackaged: true,
      })
      .mockResolvedValueOnce({
        detected: true,
        browserKind: 'chrome',
        executablePath: '/usr/bin/google-chrome',
      });

    render(<ComputerUseSection workingDir="/tmp/project" />);

    expect(await screen.findByText('settings.computerUse.browser.snapDetected')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.computerUse.browser.switchToSidebarBrowser' }),
    );
    await waitFor(() => expect(api.setBackendKind).toHaveBeenCalledWith('rsb-webview'));
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(1);

    fireEvent.click(
      await screen.findByRole('radio', { name: 'settings.computerUse.browserBackend.external.title' }),
    );
    await waitFor(() => expect(api.setBackendKind).toHaveBeenCalledWith('external'));

    expect(await screen.findByText('settings.computerUse.browser.openForLogin')).toBeTruthy();
    expect(screen.queryByText('settings.computerUse.browser.snapDetected')).toBeNull();
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
  });
});
