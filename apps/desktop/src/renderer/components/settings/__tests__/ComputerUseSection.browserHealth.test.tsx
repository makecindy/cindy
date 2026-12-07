// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  // PR #7037: retain the slow-success transition through the real component.
  // Main covers never-settling/timeout reads; this case also verifies that a
  // delayed successful detection reveals login without a missing-browser flash.
  // Tier: unit/jsdom; controlled IPC promise, no native process or wall-clock wait.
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

  // Regression: the four base reads used to gate the entire page via Promise.all.
  // Existing tests cover slow runtime probes only. A never-settling base read
  // must leave the other cards and their loaded controls usable (unit/jsdom).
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
    // Use the real IPC business handler: forced reads normally broadcast before
    // resolving, which must not overwrite a newer guide event for page entry.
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

  // My browser without its plugin: step 1 installs the plugin in place (no trip to the market page)
  // and the guidance moves on to step 2 as soon as the host reports the extension as the gap.
  it('installs the My browser plugin from settings and moves on to the extension step', async () => {
    const detail = {
      pluginId: 'market-opaque-id', ghostId: 'my-browser', namespace: null,
      releaseId: 'release-1',
      manifest: { id: 'my-browser' },
      installState: 'not-installed',
    };
    // Market ids are opaque: the plugin has to be found by the ghost id it installs as.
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

  // Standard tier: a partial catalog used to stop the shared browser setup at a toast.
  // The production entry must preserve a recovery route and perform no install.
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

  // Copying Chrome logins only serves the standalone browser, so the switch never shows elsewhere,
  // even when it is on. Turning it off (and deleting the copy) happens after switching back.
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

  // The extension step finishes in Settings: the store page opens in the user's browser rather
  // than routing through the plugin page.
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

  // 2026-11-16: without Chrome / Edge there is nowhere to add the extension, so My browser asks
  // for Chrome first instead of sending the user to an extension store that cannot open.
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

  // Item 12 (B16): when Linux only has a Snap-packaged browser, external browser
  // mode must guide the user to switch to the sidebar browser or install a native
  // package instead of presenting a broken "Open agent browser" button.
  // Gap: existing tests cover detected (native) and not-detected only.
  // Minimal failing input: external backend + `{ detected: true, snapPackaged: true }`.
  // Tier: unit/jsdom.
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

  // 依据：Codex P2 (#14385) — 切换「使用我的浏览器登录态」后，实际启动的浏览器可能从 Snap 变为原生浏览器
  // （例如从 Snap Brave 切到原生 Edge），设置页必须重新拉取主进程算出的 availability 以恢复登录入口。
  // 覆盖缺口：已有 Snap UI 测试只测静态初始态，未覆盖切换登录态后重新探测。
  // 最小失败输入：初始 Snap Brave（snapPackaged: true），开启登录态后 status 返回原生 Edge（无 snapPackaged）。
  // tier: unit/jsdom。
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

  // 依据：评审 #14385 (PRRT_kwDOTgdRUs697Kwm) 指出 Linux 独立浏览器仅检测到 Snap 时，用户点下载并安装
  // 原生浏览器后切回设置页，必须在窗口聚焦/恢复可见时重新探测以自动恢复登录入口（不加轮询）。
  // 覆盖缺口：已有测试仅覆盖切换登录态开关后的刷新，未覆盖独立模式下安装原生浏览器后切回页面自动恢复。
  // 最小失败输入：external 模式 + snapPackaged: true，触发 window focus 返回页面且二次探测返回原生 Chrome。
  // tier: unit/jsdom。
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

    // Returning to the window triggers a single deduplicated refresh while keeping current UI visible.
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

    // Once a native browser is detected, subsequent window focus events do not re-probe unnecessarily.
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(api.getBrowserStatus).toHaveBeenCalledTimes(2);
  });

  // 依据：评审 #14385 (discussion_r4783570699) 指出先切到侧边栏、安装原生浏览器后再切回独立浏览器时，
  // 返回窗口时因不是 external 不会刷新，切回后旧的 snapPackaged 仍会隐藏登录入口。
  // 覆盖缺口：上一用例只覆盖停留在 external 时窗口聚焦刷新，未覆盖后端切换回 external 的路径。
  // 最小失败输入：external + Snap → 切到 rsb-webview → 再选独立浏览器，二次探测返回原生 Chrome。
  // tier: unit/jsdom。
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
