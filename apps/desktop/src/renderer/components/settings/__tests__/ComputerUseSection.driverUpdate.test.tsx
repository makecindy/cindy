// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { translate } = vi.hoisted(() => ({
  translate: (key: string, args?: { version?: string; time?: string }) =>
    args?.version || args?.time ? `${key}: ${args.version ?? args.time}` : key,
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/lib/toast', () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { toast } from '@/lib/toast';
import { ComputerUseSection } from '../ComputerUseSection';

const updateKey = 'settings.computerUse.directControl.update';
const versionKey = 'settings.computerUse.directControl.status.version';
const oldVersion = '0.33.0';
const newVersion = '0.33.1';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function driverStatus(version = oldVersion, macos = false): ComputerDriverStatus {
  return {
    installed: true,
    version,
    executablePath: 'cua-driver',
    daemonRunning: true,
    installCommand: 'noop',
    docsUrl: 'https://example.invalid/docs',
    permissionState: {
      platform: macos ? 'macos' : 'windows',
      required: macos,
      canGrant: macos,
      status: macos ? 'granted' : 'not_required',
      accessibility: 'granted',
      screenRecording: 'granted',
      screenRecordingCapturable: 'granted',
    },
  };
}

const offer: ComputerDriverUpdateCheck = {
  currentVersion: '0.33.0',
  latestVersion: '0.33.1',
  updateAvailable: true,
  updating: false,
};
const upToDate: ComputerDriverUpdateCheck = {
  ...offer,
  currentVersion: '0.33.1',
  updateAvailable: false,
};
function installed(macos = false): ComputerDriverInstallResult {
  return { ok: true, stdout: '', stderr: '', status: driverStatus(newVersion, macos) };
}

function installApi(macos = false) {
  const computer = {
    status: vi
      .fn<(...args: unknown[]) => Promise<ComputerDriverStatus>>()
      .mockResolvedValue(driverStatus(oldVersion, macos)),
    checkUpdate: vi.fn().mockResolvedValueOnce(offer).mockResolvedValue(upToDate),
    updateDriver: vi.fn().mockResolvedValue(installed(macos)),
    onPermissionGuideStatusChanged: vi.fn(() => () => {}),
    onPermissionGuideCancelled: vi.fn(() => () => {}),
    onUpdateProgress: vi.fn((_callback: (progress: unknown) => void) => () => {}),
    cancelPermissionGrant: vi.fn(async () => {}),
  };
  const setEnabled = vi.fn(async () => ({ codexMcpRefreshed: true }));
  const getState = vi.fn(async (pluginId: string) => ({
    effectiveEnabled: pluginId === 'computer',
  }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: macos ? 'darwin' : 'win32',
      maker: {
        plugins: {
          getState,
          setEnabled,
        },
        browser: { status: vi.fn(async () => ({ detected: false })) },
        computer,
        android: { getConfig: vi.fn(async () => ({ value: {} })) },
      },
    },
  });
  return { computer, setEnabled, getState };
}

async function clickUpdate() {
  fireEvent.click(await screen.findByRole('button', { name: `${updateKey}.action` }));
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
  vi.clearAllMocks();
});

describe('ComputerUseSection driver update completion', () => {
  // Only an active full setup may move on to the second pane after the
  // driver reports that control was granted. A delayed grant can outlive Settings.
  it.each([false, true])('advances from control to recording only while setup is active (closed=%s)', async (closed) => {
    const { computer, getState } = installApi(true);
    getState.mockResolvedValue({ effectiveEnabled: false });
    const status = driverStatus(oldVersion, true);
    const missing: ComputerDriverPermissionState = {
      ...status.permissionState!,
      status: 'missing', accessibility: 'missing', screenRecording: 'missing', screenRecordingCapturable: 'missing',
    };
    computer.status.mockResolvedValue({ ...status, permissionState: missing });
    const granting = deferred<ComputerDriverPermissionGrantResult>();
    const grantPermissions = vi.fn(() => granting.promise);
    const openExternal = vi.fn(async () => ({ success: true }));
    Object.assign(computer, { grantPermissions });
    Object.assign(window.electronAPI, { openExternal });
    const view = render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.available: ${newVersion}`);
    fireEvent.click(screen.getByRole('switch', { name: 'settings.computerUse.directControl.toggleAria' }));
    await waitFor(() => expect(grantPermissions).toHaveBeenCalledOnce());
    expect(openExternal).not.toHaveBeenCalled();
    if (closed) view.unmount();
    const partial = { ...status, permissionState: { ...missing, accessibility: 'granted' as const } };
    computer.status.mockResolvedValue(partial);
    await act(async () => granting.resolve({
      ok: false, stdout: '', stderr: '', status: partial, continueToScreenRecording: true,
    }));
    expect(openExternal.mock.calls).toEqual(closed ? [] : [[
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    ]]);
  });

  // The picker may still be waiting for one grant when the user wants to open
  // the second pane. Previously the rows silently swallowed this click.
  it('opens another permission pane during a pending grant without starting a second driver request', async () => {
    const { computer } = installApi(true);
    const status = driverStatus(oldVersion, true);
    status.permissionState = {
      ...status.permissionState!,
      status: 'missing', accessibility: 'missing', screenRecording: 'missing', screenRecordingCapturable: 'missing',
    };
    computer.status.mockResolvedValue(status);
    const granting = deferred<ComputerDriverPermissionGrantResult>();
    const grantPermissions = vi.fn(() => granting.promise);
    const openExternal = vi.fn(async () => ({ success: true }));
    Object.assign(computer, { grantPermissions });
    Object.assign(window.electronAPI, { openExternal });

    render(<ComputerUseSection />);
    fireEvent.click(await screen.findByRole('button', { name: /permissions.accessibilityLabel/ }));
    await waitFor(() => expect(grantPermissions).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: /permissions.screenRecordingLabel/ }));
    await waitFor(() => expect(openExternal).toHaveBeenLastCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    ));
    expect(grantPermissions).toHaveBeenCalledOnce();
    await act(async () => granting.resolve({ ok: false, stdout: '', stderr: '', status }));
  });

  // Unit: replace the brittle JSX text scan with actual platform visibility.
  // The settings-definition migration changes t() syntax, not the permission UI.
  it.each([false, true])('shows macOS permission guidance only on macOS (%s)', async (macos) => {
    installApi(macos);
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.available: ${newVersion}`);
    expect(screen.queryByText('settings.computerUse.directControl.permissions.title') !== null).toBe(macos);
    expect(screen.queryByText('settings.computerUse.directControl.permissions.accessibilityLabel') !== null).toBe(macos);
    expect(screen.queryByText('settings.computerUse.directControl.permissions.screenRecordingLabel') !== null).toBe(macos);
  });
  // PR #7584: independent loading makes driver updates available before opt-in
  // resolves. The switch must only become off after the backend confirms it;
  // earlier update tests always started with the opt-in already loaded (unit).
  it.each([false, true])(
    'preserves persisted opt-in while update disables a still-loading configuration (write fails: %s)',
    async (fails) => {
      const { computer, getState, setEnabled } = installApi(true);
      const optIn = deferred<{ effectiveEnabled: boolean }>();
      const disabling = deferred<{ codexMcpRefreshed: boolean }>();
      getState.mockImplementation((id) =>
        id === 'computer' ? optIn.promise : Promise.resolve({ effectiveEnabled: false }),
      );
      setEnabled.mockReturnValue(disabling.promise);
      render(<ComputerUseSection />);
      await screen.findByText(`${updateKey}.available: ${newVersion}`);
      computer.status.mockRejectedValue(new Error('permission probe unavailable'));
      await clickUpdate();
      await waitFor(() => expect(setEnabled).toHaveBeenCalledWith('computer', false));
      const toggle = screen.getByRole('switch', {
        name: 'settings.computerUse.directControl.toggleAria',
      }) as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      await act(async () => {
        if (fails) disabling.reject(new Error('write failed'));
        else disabling.resolve({ codexMcpRefreshed: true });
      });
      await act(async () => {
        optIn.resolve({ effectiveEnabled: true });
      });
      expect(toggle.getAttribute('aria-checked')).toBe(fails ? 'true' : 'false');
    },
  );

  it.each(['response', 'rejection'])(
    'labels a retained offer after a failed recheck (%s)',
    async (failure) => {
      const { computer } = installApi();
      render(<ComputerUseSection />);
      await screen.findByText(`${updateKey}.available: ${newVersion}`);
      if (failure === 'response')
        computer.checkUpdate.mockResolvedValue({ ...offer, checkStatus: 'error' });
      else computer.checkUpdate.mockRejectedValue(new Error('offline'));
      fireEvent.click(screen.getByRole('button', { name: `${updateKey}.check` }));
      await screen.findByText(`${updateKey}.checkFailed`);
      expect(screen.getByText(`${updateKey}.previouslyAvailable: ${newVersion}`)).toBeTruthy();
      expect(screen.queryByText(`${updateKey}.available: ${newVersion}`)).toBeNull();
      expect(
        (screen.getByRole('button', { name: `${updateKey}.action` }) as HTMLButtonElement).disabled,
      ).toBe(false);
      expect(screen.getByRole('button', { name: `${updateKey}.retry` })).toBeTruthy();
    },
  );

  it('finishes local permission recovery even when the post-install network check is slow', async () => {
    const { computer, setEnabled } = installApi(true);
    const check = deferred<ComputerDriverUpdateCheck>();
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.available: ${newVersion}`);
    computer.checkUpdate.mockReturnValue(check.promise);
    computer.status.mockRejectedValue(new Error('permission probe unavailable'));
    await clickUpdate();
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith('computer', false));
    expect(computer.status).toHaveBeenCalledWith({
      forcePermissionProbe: true,
      freshPermissionProbe: true,
    });
    expect(toast.warning).toHaveBeenCalledWith(
      'settings.computerUse.directControl.toast.permissionPending',
    );
    await screen.findByText(`${updateKey}.checking`);
    expect(screen.getByText(`${versionKey}: ${newVersion}`)).toBeTruthy();
    expect(screen.queryByText(`${updateKey}.updating`)).toBeNull();
    await act(async () => {
      check.resolve(upToDate);
    });
  });

  it('distinguishes reading the local version from checking for updates and shows the final result', async () => {
    const { computer } = installApi();
    const status = deferred<ComputerDriverStatus>();
    const check = deferred<ComputerDriverUpdateCheck>();
    computer.status.mockReturnValue(status.promise);
    computer.checkUpdate.mockReset().mockReturnValue(check.promise);
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.readingVersion`);
    expect(computer.checkUpdate).not.toHaveBeenCalled();
    await act(async () => {
      status.resolve(driverStatus());
    });
    await screen.findByText(`${updateKey}.checking`);
    expect(screen.queryByText(`${updateKey}.upToDate`)).toBeNull();
    expect(
      (screen.getByRole('button', { name: `${updateKey}.check` }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => {
      check.resolve({ ...upToDate, checkStatus: 'success', checkedAt: Date.now() });
    });
    await screen.findByText(`${updateKey}.upToDate`);
    expect(screen.getByText(new RegExp(`${updateKey}.lastChecked:`))).toBeTruthy();
    expect(screen.queryByText(`${updateKey}.checking`)).toBeNull();
  });

  it.each(['response', 'rejection'])(
    'shows a failed check and lets retry bypass the cache (%s)',
    async (failure) => {
      const { computer } = installApi();
      computer.checkUpdate.mockReset();
      if (failure === 'response') {
        computer.checkUpdate.mockResolvedValueOnce({
          ...offer,
          latestVersion: null,
          updateAvailable: false,
          checkStatus: 'error',
        });
      } else {
        computer.checkUpdate.mockRejectedValueOnce(new Error('offline'));
      }
      const retry = deferred<ComputerDriverUpdateCheck>();
      computer.checkUpdate.mockReturnValue(retry.promise);
      render(<ComputerUseSection />);
      await screen.findByText(`${updateKey}.checkFailed`);
      expect(screen.queryByText(`${updateKey}.upToDate`)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: `${updateKey}.retry` }));
      expect(computer.checkUpdate).toHaveBeenLastCalledWith({ force: true });
      await screen.findByText(`${updateKey}.checking`);
      await act(async () => {
        retry.resolve(offer);
      });
      await screen.findByText(`${updateKey}.available: ${newVersion}`);
      expect(screen.queryByText(`${updateKey}.checkFailed`)).toBeNull();
    },
  );

  it('explains a rate-limited check instead of a generic failure', async () => {
    const { computer } = installApi();
    computer.checkUpdate.mockReset().mockResolvedValueOnce({
      ...offer,
      latestVersion: null,
      updateAvailable: false,
      checkStatus: 'error',
      checkError: { kind: 'rate_limited' },
    });
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.rateLimited`);
    expect(screen.queryByText(`${updateKey}.checkFailed`)).toBeNull();
    expect(screen.getByRole('button', { name: `${updateKey}.retry` })).toBeTruthy();
  });

  it('keeps manual checking available when up to date and displays a newly found update', async () => {
    const { computer } = installApi();
    computer.checkUpdate.mockReset().mockResolvedValueOnce(upToDate).mockResolvedValue(offer);
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.upToDate`);
    fireEvent.click(screen.getByRole('button', { name: `${updateKey}.check` }));
    await screen.findByText(`${updateKey}.available: ${newVersion}`);
    expect(computer.checkUpdate).toHaveBeenLastCalledWith({ force: true });
  });

  it('still joins an update when opt-in loading changes the callback during its check', async () => {
    const { computer, getState } = installApi();
    const optIn = deferred<{ effectiveEnabled: boolean }>();
    const check = deferred<ComputerDriverUpdateCheck>();
    getState.mockImplementation((pluginId) =>
      pluginId === 'computer' ? optIn.promise : Promise.resolve({ effectiveEnabled: false }),
    );
    computer.checkUpdate.mockReset().mockReturnValue(check.promise);
    render(<ComputerUseSection />);
    await waitFor(() => expect(computer.checkUpdate).toHaveBeenCalledOnce());
    await act(async () => {
      optIn.resolve({ effectiveEnabled: true });
    });
    computer.checkUpdate.mockResolvedValue(upToDate);
    await act(async () => {
      check.resolve({ ...offer, updating: true });
    });
    await screen.findByText(`${versionKey}: ${newVersion}`);
    expect(computer.updateDriver).toHaveBeenCalledExactlyOnceWith({ joinOnly: true });
    expect(screen.queryByRole('button', { name: `${updateKey}.action` })).toBeNull();
  });

  // Background updates start in main without a click. With Settings open, the page
  // must join that install (never start another) and say the result was automatic.
  it('joins a background update that starts while Settings is open and labels the result', async () => {
    const { computer, setEnabled } = installApi(true);
    const result = installed(true);
    computer.updateDriver.mockResolvedValue({
      ...result,
      updateSource: 'background',
      status: { ...result.status, permissionState: { ...result.status.permissionState!, status: 'missing' } },
    });
    const current = { ...offer, latestVersion: oldVersion, updateAvailable: false };
    const autoUpdated = {
      ...upToDate,
      autoUpdated: { fromVersion: oldVersion, version: newVersion, at: 1, permissionsNeedAttention: false },
    };
    computer.checkUpdate.mockReset().mockResolvedValueOnce(current).mockResolvedValue(autoUpdated);
    const listeners: Array<(progress: unknown) => void> = [];
    computer.onUpdateProgress.mockImplementation((callback: (progress: unknown) => void) => {
      listeners.push(callback);
      return () => {};
    });
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.upToDate`);
    act(() => listeners.at(-1)!({ phase: 'downloading', downloadedBytes: 1, totalBytes: 10 }));
    await screen.findByText(`${updateKey}.autoUpdated: ${newVersion}`);
    expect(computer.updateDriver).toHaveBeenCalledExactlyOnceWith({ joinOnly: true });
    expect(computer.status).not.toHaveBeenCalledWith({ forcePermissionProbe: true, freshPermissionProbe: true });
    expect(setEnabled).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it.each(['manual', 'background'])('only reports a background failure when the user attempted an update (%s)', async (intent) => {
    const { computer, setEnabled } = installApi(true);
    const result = {
      ...installed(true), ok: false, updateSource: 'background', status: driverStatus(oldVersion, true),
    };
    computer.updateDriver.mockResolvedValue(result);
    computer.checkUpdate.mockReset().mockResolvedValue(offer);
    render(<ComputerUseSection />);
    const update = await screen.findByRole('button', { name: `${updateKey}.action` });
    if (intent === 'manual') {
      fireEvent.click(update);
    } else {
      const progress = computer.onUpdateProgress.mock.calls.at(-1)?.[0];
      act(() => progress?.({ phase: 'downloading', background: true }));
    }
    await waitFor(() => expect(computer.checkUpdate).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: `${updateKey}.action` })).toBeTruthy();
    expect(vi.mocked(toast.error).mock.calls).toEqual(intent === 'manual' ? [[`${updateKey}.toast.failed`]] : []);
    expect(toast.success).not.toHaveBeenCalled();
    expect(computer.status).not.toHaveBeenCalledWith({ forcePermissionProbe: true, freshPermissionProbe: true });
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it.each([false, true])('recovers permissions after a late join only for a manual install (background=%s)', async (background) => {
    const { computer, setEnabled } = installApi(true);
    const result = installed(true);
    const missing = {
      ...result.status,
      permissionState: { ...result.status.permissionState!, status: 'missing' as const, accessibility: 'missing' as const },
    };
    computer.checkUpdate.mockReset()
      .mockResolvedValueOnce({ ...offer, updating: true, ...(background ? { updatingInBackground: true } : {}) })
      .mockResolvedValue(upToDate);
    computer.updateDriver.mockResolvedValue({ ...result, updateSource: 'status-only' });
    computer.status.mockResolvedValueOnce(driverStatus(oldVersion, true)).mockResolvedValue(missing);
    render(<ComputerUseSection />);
    await screen.findByText(`${updateKey}.upToDate`);
    expect(computer.updateDriver).toHaveBeenCalledExactlyOnceWith({ joinOnly: true });
    const fresh = { forcePermissionProbe: true, freshPermissionProbe: true };
    if (background) {
      expect(computer.status).not.toHaveBeenCalledWith(fresh);
      expect(setEnabled).not.toHaveBeenCalled();
    } else {
      expect(computer.status).toHaveBeenCalledWith(fresh);
      expect(setEnabled).toHaveBeenCalledExactlyOnceWith('computer', false);
    }
    expect(toast.success).not.toHaveBeenCalled();
  });

  // Opening Settings mid-install: the opening check and the first broadcast both
  // report the same install. Each join reprobes permissions (restarting the
  // daemon), so the page must join once. Minimal input: broadcast before the check returns.
  it('joins a running install once when the opening check also reports it', async () => {
    const { computer } = installApi();
    const opening = deferred<ComputerDriverUpdateCheck>();
    computer.checkUpdate.mockReset().mockReturnValueOnce(opening.promise).mockResolvedValue(upToDate);
    const join = deferred<ComputerDriverInstallResult>();
    computer.updateDriver.mockReturnValue(join.promise);
    const listeners: Array<(progress: unknown) => void> = [];
    computer.onUpdateProgress.mockImplementation((callback: (progress: unknown) => void) => {
      listeners.push(callback);
      return () => {};
    });
    render(<ComputerUseSection />);
    await waitFor(() => expect(computer.checkUpdate).toHaveBeenCalledOnce());
    await waitFor(() => expect(listeners).not.toHaveLength(0));
    act(() => listeners.at(-1)!({ phase: 'downloading', downloadedBytes: null, totalBytes: null }));
    await act(async () => opening.resolve({ ...offer, updating: true }));
    await act(async () => join.resolve(installed()));
    await screen.findByText(`${updateKey}.upToDate`);
    expect(computer.updateDriver).toHaveBeenCalledExactlyOnceWith({ joinOnly: true });
  });

  // A fast background install can finish before any progress reaches the page.
  // The stale offer must go away; clicking it would fail with no update left to install.
  it('drops a stale offer when a background install finishes unseen', async () => {
    const { computer } = installApi();
    const listeners: Array<(progress: unknown) => void> = [];
    computer.onUpdateProgress.mockImplementation((callback: (progress: unknown) => void) => {
      listeners.push(callback);
      return () => {};
    });
    render(<ComputerUseSection />);
    await screen.findByRole('button', { name: `${updateKey}.action` });
    act(() => listeners.at(-1)!({ phase: 'done', downloadedBytes: null, totalBytes: null }));
    await screen.findByText(`${updateKey}.upToDate`);
    expect(screen.queryByRole('button', { name: `${updateKey}.action` })).toBeNull();
    expect(computer.updateDriver).not.toHaveBeenCalled();
  });

  // Shared download progress replaced the bare 2px edge bar: speed and time left are visible.
  it('shows the shared download meter while the update downloads', async () => {
    const { computer } = installApi(true);
    const install = deferred<ComputerDriverInstallResult>();
    computer.updateDriver.mockReturnValue(install.promise);
    let push: (progress: unknown) => void = () => {};
    computer.onUpdateProgress.mockImplementation((callback: typeof push) => {
      push = callback;
      return () => {};
    });
    render(<ComputerUseSection />);
    await clickUpdate();
    await waitFor(() => expect(computer.onUpdateProgress).toHaveBeenCalled());
    act(() =>
      push({
        phase: 'downloading',
        downloadedBytes: 4 * 1024 * 1024,
        totalBytes: 10 * 1024 * 1024,
        download: {
          phase: 'downloading',
          loaded: 4 * 1024 * 1024,
          total: 10 * 1024 * 1024,
          percent: 40,
          speedBps: 1024 * 1024,
          etaSeconds: 6,
        },
      }),
    );
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
    expect(screen.getByText(/1\.0 MB\/s/)).toBeTruthy();
    act(() => push({ phase: 'done', downloadedBytes: null, totalBytes: null }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    await act(async () => install.resolve(installed(true)));
  });

  it('shows the installed version and clears the offer on success', async () => {
    installApi();
    render(<ComputerUseSection />);
    await clickUpdate();
    await screen.findByText(`${versionKey}: ${newVersion}`);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`${updateKey}.toast.success`));
    expect(screen.queryByText(`${updateKey}.available: 0.33.1`)).toBeNull();
    expect(screen.queryByRole('button', { name: `${updateKey}.action` })).toBeNull();
  });

  it.each([true, false])(
    'refreshes actual state after an installer error (binary replaced: %s)',
    async (replaced) => {
      const { computer } = installApi();
      computer.updateDriver.mockRejectedValue(new Error('installer cleanup failed'));
      render(<ComputerUseSection />);
      await screen.findByText(`${versionKey}: ${oldVersion}`);
      computer.status.mockResolvedValue(driverStatus(replaced ? newVersion : oldVersion));
      computer.checkUpdate.mockResolvedValue(replaced ? upToDate : offer);
      await clickUpdate();
      await waitFor(() =>
        expect(computer.status).toHaveBeenCalledWith({ skipPermissionProbe: true }),
      );
      await waitFor(() => expect(computer.checkUpdate).toHaveBeenCalledTimes(2));
      await screen.findByText(`${versionKey}: ${replaced ? newVersion : oldVersion}`);
      await waitFor(() => {
        const button = screen.queryByRole('button', { name: `${updateKey}.action` });
        if (replaced) expect(button).toBeNull();
        else expect((button as HTMLButtonElement).disabled).toBe(false);
      });
      expect(toast.success).not.toHaveBeenCalled();
    },
  );

  it('publishes the new version before a slow permission check and reports its failure separately', async () => {
    const { computer, setEnabled } = installApi(true);
    const permissions = deferred<ComputerDriverStatus>();
    render(<ComputerUseSection />);
    await screen.findByText(`${versionKey}: ${oldVersion}`);
    computer.status.mockReturnValue(permissions.promise);
    await clickUpdate();
    await screen.findByText(`${versionKey}: ${newVersion}`);
    expect(screen.queryByRole('button', { name: `${updateKey}.action` })).toBeNull();
    await act(async () => {
      permissions.reject(new Error('permission probe failed'));
    });
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        'settings.computerUse.directControl.toast.permissionPending',
      ),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(setEnabled).toHaveBeenCalledWith('computer', false);
    expect(screen.getByText(`${versionKey}: ${newVersion}`)).toBeTruthy();
    expect(screen.queryByText(`${updateKey}.available: 0.33.1`)).toBeNull();
  });

  it('keeps the verified version when the permission probe returns an unavailable status', async () => {
    const { computer } = installApi(true);
    render(<ComputerUseSection />);
    await screen.findByText(`${versionKey}: ${oldVersion}`);
    computer.status.mockResolvedValue({
      ...driverStatus(newVersion, true),
      installed: false,
      version: null,
      permissionState: { platform: 'macos', required: true, canGrant: true, status: 'unknown' },
    });
    await clickUpdate();
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(screen.getByText(`${versionKey}: ${newVersion}`)).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'joins the existing update after reopening (installer succeeds: %s)',
    async (succeeds) => {
      const { computer } = installApi();
      const installation = deferred<ComputerDriverInstallResult>();
      computer.updateDriver.mockReturnValue(installation.promise);
      const first = render(<ComputerUseSection />);
      await clickUpdate();
      first.unmount();
      computer.checkUpdate.mockResolvedValue({ ...offer, updating: true });
      render(<ComputerUseSection />);
      await waitFor(() =>
        expect(computer.updateDriver).toHaveBeenLastCalledWith({ joinOnly: true }),
      );
      computer.status.mockResolvedValue(driverStatus(newVersion));
      computer.checkUpdate.mockResolvedValue(upToDate);
      await act(async () => {
        if (succeeds) installation.resolve(installed());
        else installation.reject(new Error('installer cleanup failed'));
      });
      await screen.findByText(`${versionKey}: ${newVersion}`);
      expect(computer.updateDriver.mock.calls).toEqual([[undefined], [{ joinOnly: true }]]);
      expect(screen.queryByRole('button', { name: `${updateKey}.action` })).toBeNull();
      expect(toast.success).toHaveBeenCalledTimes(succeeds ? 1 : 0);
      expect(toast.error).toHaveBeenCalledTimes(succeeds ? 0 : 1);
    },
  );
});
