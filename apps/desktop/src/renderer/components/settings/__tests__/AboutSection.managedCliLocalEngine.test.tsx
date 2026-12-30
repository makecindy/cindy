// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, values?: { name?: string }) => (values?.name ? `${key} ${values.name}` : key),
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => null,
}));
vi.mock('@/hooks/useAutoUpdateSettings', () => ({
  useAutoUpdateSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useAnalyticsSettings', () => ({
  useAnalyticsSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useLogUploadSettings', () => ({
  useLogUploadSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useExperimentalFeatures', () => ({
  useExperimentalFlag: () => ({ enabled: false, setEnabled: vi.fn() }),
}));
vi.mock('@/components/log-support/LogSupportActions', () => ({
  OpenLogsRow: () => null,
  UploadLogsRow: () => null,
}));
vi.mock('../PiKernelVersionRow', () => ({
  PiKernelVersionRow: () => null,
}));

import { AboutSection } from '../AboutSection';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

type ManagedKind = 'claude-code' | 'codex';

describe('AboutSection managed CLI and Windows local engine synchronization', () => {
  let disabledByKind: Record<ManagedKind, boolean>;
  let lockedByEnvByKind: Record<ManagedKind, boolean>;
  let localSourceByKind: Record<ManagedKind, { path: string; invalid: boolean }>;
  let authStateListeners: Array<(payload: { agentKind?: string }) => void>;
  const getBinaryVersion = vi.fn();
  const engineRootGet = vi.fn();
  const engineRootChoose = vi.fn();
  const engineRootReset = vi.fn();
  const engineRootSource = vi.fn();
  const managedCli = vi.fn();
  const onAuthStateChanged = vi.fn();

  const renderAbout = () =>
    render(
      <ConfirmDialogProvider>
        <AboutSection />
      </ConfirmDialogProvider>,
    );

  async function openHarnessMenu(name: 'Claude Code' | 'Codex') {
    await waitFor(() => expect(screen.queryByText('settings.about.harnessChecking')).toBeNull());
    fireEvent.keyDown(screen.getByRole('button', { name: `settings.about.harnessManage ${name}` }), {
      key: 'ArrowDown',
    });
    await screen.findByRole('menu');
  }

  beforeEach(() => {
    vi.clearAllMocks();
    disabledByKind = { 'claude-code': false, codex: false };
    lockedByEnvByKind = { 'claude-code': false, codex: false };
    localSourceByKind = {
      'claude-code': { path: '', invalid: false },
      codex: { path: 'C:\\tools\\codex.exe', invalid: false },
    };
    authStateListeners = [];
    onAuthStateChanged.mockImplementation((cb: (payload: { agentKind?: string }) => void) => {
      authStateListeners.push(cb);
      return () => {
        authStateListeners = authStateListeners.filter(fn => fn !== cb);
      };
    });
    HTMLElement.prototype.scrollIntoView = vi.fn();

    getBinaryVersion.mockImplementation((kind: ManagedKind) => {
      if (disabledByKind[kind]) {
        return Promise.resolve({
          kind,
          binaryPath: null,
          version: null,
          error: 'engine_disabled',
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
        });
      }
      return Promise.resolve({
        kind,
        binaryPath: `C:\\managed\\${kind}.exe`,
        version: '1.0.0',
        latestVersion: null,
        updateAvailable: false,
        latestCheckFailed: false,
      });
    });

    engineRootGet.mockResolvedValue('');
    engineRootChoose.mockResolvedValue('');
    engineRootReset.mockResolvedValue('');

    engineRootSource.mockImplementation((kind: ManagedKind, action: 'get' | 'choose' | 'reset') => {
      if (action === 'get') {
        return Promise.resolve({ ...localSourceByKind[kind] });
      }
      if (action === 'choose') {
        if (disabledByKind[kind]) {
          return Promise.reject(
            new Error(
              "Error invoking remote method 'engine-root:source': Error: [PRECONDITION_FAILED] managed cli is uninstalled",
            ),
          );
        }
        localSourceByKind[kind] = { path: `C:\\picked\\${kind}.exe`, invalid: false };
        return Promise.resolve({ ...localSourceByKind[kind] });
      }
      localSourceByKind[kind] = { path: '', invalid: false };
      return Promise.resolve({ ...localSourceByKind[kind] });
    });

    managedCli.mockImplementation((kind: ManagedKind, action: 'get' | 'uninstall' | 'install') => {
      if (action === 'uninstall') {
        disabledByKind[kind] = true;
        localSourceByKind[kind] = { path: '', invalid: false };
      } else if (action === 'install') {
        disabledByKind[kind] = false;
      }
      return Promise.resolve({
        disabled: disabledByKind[kind],
        lockedByEnv: lockedByEnvByKind[kind],
        cleanupIncomplete: false,
        hasResidualFiles: false,
      });
    });

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'win32',
      openExternal: vi.fn(async () => ({ success: true })),
      engineRoot: {
        get: engineRootGet,
        choose: engineRootChoose,
        reset: engineRootReset,
        source: engineRootSource,
        managedCli,
      },
      maker: {
        auth: {
          onStateChanged: onAuthStateChanged,
        },
        agent: {
          getBinaryVersion,
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('clears the stale local exe path, hides managed reset, disables choose on uninstall, and re-enables on reinstall', async () => {
    renderAbout();

    await screen.findByText('C:\\tools\\codex.exe');
    const chooseCodexBtn = screen.getByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    }) as HTMLButtonElement;
    expect(chooseCodexBtn.disabled).toBe(false);
    expect(
      screen.getByRole('button', { name: 'Codex — settings.about.storage.managedEngine' }),
    ).toBeTruthy();

    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessUninstallButton Codex' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.about.harnessUninstallConfirm Codex' }),
    );

    await waitFor(() => {
      expect(screen.queryByText('C:\\tools\\codex.exe')).toBeNull();
      expect(
        screen.queryByRole('button', { name: 'Codex — settings.about.storage.managedEngine' }),
      ).toBeNull();
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();
    });

    const chooseCcBtn = screen.getByRole('button', {
      name: 'Claude Code — settings.about.storage.localEngine',
    }) as HTMLButtonElement;
    expect(chooseCcBtn.disabled).toBe(false);

    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' }));

    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(false);
      expect(screen.queryByText('settings.about.harnessUninstalledError')).toBeNull();
    });
  });

  it('lets the user uninstall Codex while its reinstall is still running, without reporting a failed install', async () => {
    disabledByKind.codex = true;
    let rejectInstall!: (error: Error) => void;
    let finishUninstall!: () => void;
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation((kind: ManagedKind, action: 'get' | 'uninstall' | 'install') => {
      if (action === 'install') return new Promise((_resolve, reject) => { rejectInstall = reject; });
      if (action === 'uninstall') {
        return new Promise((resolve) => { finishUninstall = () => resolve(respond(kind, action)); });
      }
      return respond(kind, action);
    });
    renderAbout();
    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' }));
    await screen.findByText('settings.about.harnessInstalling');

    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessUninstallButton Codex' }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.harnessUninstallConfirm Codex' }));
    await waitFor(() => expect(managedCli).toHaveBeenCalledWith('codex', 'uninstall'));
    await act(async () => { rejectInstall(new Error('managed cli install interrupted')); });

    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText('settings.about.harnessUninstalling')).toBeTruthy();

    await act(async () => { finishUninstall(); });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.about.harnessUninstalledToast Codex'));
    await waitFor(() => expect(screen.queryByText('settings.about.harnessUninstalling')).toBeNull());
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('offers to clean up what a failed reinstall left behind without reopening the page', async () => {
    disabledByKind.codex = true;
    let residual = false;
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation(async (kind: ManagedKind, action: string) => {
      if (action === 'install') {
        residual = true;
        throw new Error('managed cli install failed');
      }
      return { ...(await respond(kind, action)), hasResidualFiles: residual };
    });
    renderAbout();
    await openHarnessMenu('Codex');
    expect(screen.queryByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.harnessInstallFailed Codex'));
    await waitFor(() => expect(screen.queryByText('settings.about.harnessInstalling')).toBeNull());

    await openHarnessMenu('Codex');
    expect(screen.getByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' })).toBeTruthy();
  });

  it('drops the cleanup entry and stays uninstalled when another window is already reinstalling', async () => {
    disabledByKind.codex = true;
    let reinstalling = false;
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation(async (kind: ManagedKind, action: string) => {
      if (action === 'cleanup') throw new Error('[PRECONDITION_FAILED] managed cli operation already in progress');
      return { ...(await respond(kind, action)), hasResidualFiles: !reinstalling };
    });
    renderAbout();
    await openHarnessMenu('Codex');
    reinstalling = true;
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.harnessUninstallFailed Codex'));
    await waitFor(() => expect(screen.queryByText('settings.about.harnessUninstalling')).toBeNull());

    expect(managedCli).not.toHaveBeenCalledWith('codex', 'uninstall');
    await openHarnessMenu('Codex');
    expect(screen.queryByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' })).toBeTruthy();
  });

  it.each(['before', 'after'] as const)('still reports the install that finishes %s an uninstall fails', async (order) => {
    disabledByKind.codex = true;
    let finishInstall!: () => void;
    let failUninstall!: () => void;
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation((kind: ManagedKind, action: string) => {
      if (action === 'install') return new Promise((resolve) => { finishInstall = () => resolve(respond(kind, action)); });
      if (action === 'uninstall') return new Promise((_resolve, reject) => { failUninstall = () => reject(new Error('state could not be saved')); });
      return respond(kind, action);
    });
    renderAbout();
    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' }));
    await screen.findByText('settings.about.harnessInstalling');
    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessUninstallButton Codex' }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.harnessUninstallConfirm Codex' }));
    await waitFor(() => expect(managedCli).toHaveBeenCalledWith('codex', 'uninstall'));

    if (order === 'before') {
      await act(async () => { finishInstall(); });
      await act(async () => { failUninstall(); });
    } else {
      await act(async () => { failUninstall(); });
      expect(screen.getByText('settings.about.harnessInstalling')).toBeTruthy();
      await act(async () => { finishInstall(); });
    }

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.about.harnessInstalledToast Codex'));
    expect(toast.error).toHaveBeenCalledWith('settings.about.harnessUninstallFailed Codex');
    await waitFor(() => expect(screen.queryByText('settings.about.harnessInstalling')).toBeNull());
  });

  it('reports a failed install once when an uninstall confirmed right after it is refused', async () => {
    disabledByKind.codex = true;
    let failInstall!: () => void;
    let releaseGet: (() => void) | undefined;
    let installFailed = false;
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation((kind: ManagedKind, action: string) => {
      if (action === 'install') return new Promise((_resolve, reject) => { failInstall = () => { installFailed = true; reject(new Error('install failed')); }; });
      if (action === 'uninstall') return Promise.reject(new Error('refused'));
      if (kind === 'codex' && installFailed && !releaseGet) {
        return new Promise((resolve) => { releaseGet = () => resolve(respond(kind, action)); });
      }
      return respond(kind, action);
    });
    renderAbout();
    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' }));
    await screen.findByText('settings.about.harnessInstalling');
    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessUninstallButton Codex' }));
    const confirm = await screen.findByRole('button', { name: 'settings.about.harnessUninstallConfirm Codex' });
    await act(async () => { failInstall(); });
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.harnessUninstallFailed Codex'));
    await act(async () => { releaseGet?.(); });

    expect(toast.error.mock.calls.map(([message]) => message)).toEqual([
      'settings.about.harnessInstallFailed Codex',
      'settings.about.harnessUninstallFailed Codex',
    ]);
  });

  it('records only a controlled code when the leftover state cannot be read after a failure', async () => {
    disabledByKind.codex = true;
    let installFailed = false;
    const logToMain = vi.fn();
    Object.assign(window.electronAPI, { logToMain });
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation(async (kind: ManagedKind, action: string) => {
      if (action === 'install') { installFailed = true; throw new Error('install failed'); }
      if (kind === 'codex' && installFailed) throw new Error("Error invoking remote method 'engine-root:managed-cli': Error: [INTERNAL] /Users/someone/secret");
      return respond(kind, action);
    });
    renderAbout();
    await openHarnessMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Codex' }));

    await waitFor(() => expect(logToMain).toHaveBeenCalledOnce());
    expect(logToMain.mock.calls[0]!.join(' ')).toContain('"code":"INTERNAL"');
    expect(logToMain.mock.calls[0]!.join(' ')).not.toContain('secret');
  });

  it('asks before cleaning up an engine that is only disabled by the environment', async () => {
    disabledByKind.codex = true;
    lockedByEnvByKind.codex = true;
    const respond = managedCli.getMockImplementation()!;
    managedCli.mockImplementation(async (kind: ManagedKind, action: string) => ({
      ...(await respond(kind, action)), hasResidualFiles: true,
    }));
    renderAbout();
    await openHarnessMenu('Codex');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' }));

    expect(await screen.findByRole('button', { name: 'settings.about.harnessUninstallConfirm Codex' })).toBeTruthy();
    expect(managedCli).not.toHaveBeenCalledWith('codex', 'uninstall');
    expect(managedCli).not.toHaveBeenCalledWith('codex', 'cleanup');
  });

  it('disables choose on mount when Codex is already uninstalled', async () => {
    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };

    renderAbout();

    const chooseCodexBtn = (await screen.findByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();
    });
  });

  it('shows the uninstalled error toast and disables choose when choose hits PRECONDITION_FAILED in a race', async () => {
    renderAbout();

    await screen.findByText('C:\\tools\\codex.exe');
    const chooseCodexBtn = screen.getByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    }) as HTMLButtonElement;
    expect(chooseCodexBtn.disabled).toBe(false);

    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };
    fireEvent.click(chooseCodexBtn);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Codex — settings.about.harnessUninstalledError');
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.queryByText('C:\\tools\\codex.exe')).toBeNull();
    });
    expect(toast.error).not.toHaveBeenCalledWith('settings.about.storage.localEngineError');
  });

  it('revalidates and re-enables choose when another window reinstalls the CLI and broadcasts auth state', async () => {
    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };

    renderAbout();

    const chooseCodexBtn = (await screen.findByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();
    });

    disabledByKind.codex = false;
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(false);
      expect(screen.queryByText('settings.about.harnessUninstalledError')).toBeNull();
    });
  });

  it('keeps Codex uninstalled when a version check started before the uninstall completes late', async () => {
    const staleVersion = {
      kind: 'codex',
      binaryPath: 'C:\\managed\\codex.exe',
      version: '1.0.0',
      latestVersion: '1.1.0',
      updateAvailable: true,
      latestCheckFailed: false,
    };
    const pendingCheck = Promise.withResolvers<typeof staleVersion>();
    const probeLocal = getBinaryVersion.getMockImplementation()!;
    getBinaryVersion.mockImplementation((kind: ManagedKind, options?: { checkLatest?: boolean }) =>
      kind === 'codex' && options?.checkLatest ? pendingCheck.promise : probeLocal(kind),
    );

    renderAbout();

    await screen.findByText('settings.about.harnessChecking');
    const chooseCodexBtn = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Codex — settings.about.storage.localEngine',
    });

    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });
    expect(chooseCodexBtn.disabled).toBe(true);
    expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();

    await act(async () => {
      pendingCheck.resolve(staleVersion);
    });
    expect(chooseCodexBtn.disabled).toBe(true);
    expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();
    expect(screen.queryByText('settings.about.harnessUpdateAvailable')).toBeNull();
  });

  it('preserves a discovered CLI update when an auth-state broadcast arrives without changing the installed binary', async () => {
    getBinaryVersion.mockImplementation((kind: ManagedKind, options?: { checkLatest?: boolean }) => {
      const local = {
        kind,
        binaryPath: `C:\\managed\\${kind}.exe`,
        version: '1.0.0',
        latestCheckFailed: false,
      };
      if (kind === 'codex' && options?.checkLatest) {
        return Promise.resolve({
          ...local,
          latestVersion: '1.1.0',
          updateAvailable: true,
        });
      }
      return Promise.resolve({
        ...local,
        latestVersion: null,
        updateAvailable: false,
      });
    });

    renderAbout();

    await screen.findByText('settings.about.harnessUpdateAvailable');
    const codexVersionCallsBefore = getBinaryVersion.mock.calls.filter(([kind]) => kind === 'codex').length;
    const codexSourceCallsBefore = engineRootSource.mock.calls.filter(([kind]) => kind === 'codex').length;

    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    await waitFor(() => {
      expect(managedCli).toHaveBeenCalledWith('codex', 'get');
    });
    expect(getBinaryVersion.mock.calls.filter(([kind]) => kind === 'codex').length).toBe(codexVersionCallsBefore);
    expect(engineRootSource.mock.calls.filter(([kind]) => kind === 'codex').length).toBe(codexSourceCallsBefore);
    expect(screen.getByText('settings.about.harnessUpdateAvailable')).toBeTruthy();

    await openHarnessMenu('Codex');
    expect(
      screen.getByRole('menuitem', { name: /harnessUpdateButton Codex.*1\.1\.0/ }).getAttribute('aria-disabled'),
    ).not.toBe('true');
  });

  it('shows the environment-disabled notice on LocalEngineRow when lockedByEnv is set', async () => {
    disabledByKind.codex = true;
    lockedByEnvByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };

    renderAbout();

    const chooseCodexBtn = (await screen.findByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.getByText('settings.about.harnessEnvDisabledFootnote')).toBeTruthy();
    });
    expect(screen.queryByText('settings.about.harnessUninstalledError')).toBeNull();
  });

  it('ignores a mid-reinstall binary_not_ready broadcast so a failed cross-window reinstall stays disabled', async () => {
    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };
    let reinstalling = false;

    const baseGetBinaryVersion = getBinaryVersion.getMockImplementation()!;
    getBinaryVersion.mockImplementation((kind: ManagedKind, options?: { checkLatest?: boolean }) => {
      if (kind === 'codex' && reinstalling) {
        return Promise.resolve({
          kind,
          binaryPath: null,
          version: null,
          error: 'binary_not_ready',
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
        });
      }
      return baseGetBinaryVersion(kind, options);
    });

    renderAbout();

    const chooseCodexBtn = (await screen.findByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();
    });

    disabledByKind.codex = false;
    reinstalling = true;
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    disabledByKind.codex = true;
    reinstalling = false;
    expect(chooseCodexBtn.disabled).toBe(true);
    expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();

    disabledByKind.codex = false;
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(false);
      expect(screen.queryByText('settings.about.harnessUninstalledError')).toBeNull();
    });
  });

  it('keeps choose enabled when a stale PRECONDITION_FAILED rejection resolves after another window reinstalled Codex', async () => {
    renderAbout();

    await screen.findByText('C:\\tools\\codex.exe');
    const chooseCodexBtn = screen.getByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    }) as HTMLButtonElement;
    expect(chooseCodexBtn.disabled).toBe(false);

    const pendingRejection = Promise.withResolvers<never>();
    const baseSource = engineRootSource.getMockImplementation()!;
    engineRootSource.mockImplementation((kind: ManagedKind, action: 'get' | 'choose' | 'reset') => {
      if (kind === 'codex' && action === 'choose') {
        return pendingRejection.promise;
      }
      return baseSource(kind, action);
    });

    fireEvent.click(chooseCodexBtn);

    disabledByKind.codex = false;
    localSourceByKind.codex = { path: '', invalid: false };
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    await act(async () => {
      pendingRejection.reject(
        new Error(
          "Error invoking remote method 'engine-root:source': Error: [PRECONDITION_FAILED] managed cli is uninstalled",
        ),
      );
    });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Codex — settings.about.harnessUninstalledError');
      expect(chooseCodexBtn.disabled).toBe(false);
      expect(screen.queryByText('settings.about.harnessUninstalledError')).toBeNull();
    });
  });

  it('reconciles to enabled when another window completes reinstall before the initial managedCli probe resolves', async () => {
    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };
    const initialManagedCliGet = Promise.withResolvers<{
      disabled: boolean;
      lockedByEnv: boolean;
      cleanupIncomplete: boolean;
      hasResidualFiles: boolean;
    }>();
    let interceptedFirstCodexGet = false;
    const baseManagedCli = managedCli.getMockImplementation()!;
    managedCli.mockImplementation((kind: ManagedKind, action: 'get' | 'uninstall' | 'install') => {
      if (kind === 'codex' && action === 'get' && !interceptedFirstCodexGet) {
        interceptedFirstCodexGet = true;
        return initialManagedCliGet.promise;
      }
      return baseManagedCli(kind, action);
    });

    renderAbout();

    const chooseCodexBtn = (await screen.findByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(interceptedFirstCodexGet).toBe(true);
      expect(chooseCodexBtn.disabled).toBe(true);
    });

    disabledByKind.codex = false;
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    await act(async () => {
      initialManagedCliGet.resolve({
        disabled: false,
        lockedByEnv: false,
        cleanupIncomplete: false,
        hasResidualFiles: false,
      });
    });

    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(false);
      expect(screen.queryByText('settings.about.harnessUninstalledError')).toBeNull();
      expect(screen.queryByText('settings.about.version.uninstalled')).toBeNull();
    });
  });

  it('drops a pending initial reconciliation probe when an external uninstall refresh arrives', async () => {
    disabledByKind.codex = true;
    localSourceByKind.codex = { path: '', invalid: false };
    const initialManagedCliGet = Promise.withResolvers<{
      disabled: boolean;
      lockedByEnv: boolean;
      cleanupIncomplete: boolean;
      hasResidualFiles: boolean;
    }>();
    const pendingReconcileVersion = Promise.withResolvers<{
      kind: ManagedKind;
      binaryPath: string;
      version: string;
      latestVersion: null;
      updateAvailable: boolean;
      latestCheckFailed: boolean;
    }>();
    let interceptedFirstManagedCli = false;
    let codexVersionCalls = 0;
    const baseManagedCli = managedCli.getMockImplementation()!;
    managedCli.mockImplementation((kind: ManagedKind, action: 'get' | 'uninstall' | 'install') => {
      if (kind === 'codex' && action === 'get' && !interceptedFirstManagedCli) {
        interceptedFirstManagedCli = true;
        return initialManagedCliGet.promise;
      }
      return baseManagedCli(kind, action);
    });
    const baseGetBinaryVersion = getBinaryVersion.getMockImplementation()!;
    getBinaryVersion.mockImplementation((kind: ManagedKind, options?: { checkLatest?: boolean }) => {
      if (kind === 'codex' && !options?.checkLatest) {
        codexVersionCalls += 1;
        if (codexVersionCalls === 2) {
          return pendingReconcileVersion.promise;
        }
      }
      return baseGetBinaryVersion(kind, options);
    });

    renderAbout();

    const chooseCodexBtn = (await screen.findByRole('button', {
      name: 'Codex — settings.about.storage.localEngine',
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(interceptedFirstManagedCli).toBe(true);
      expect(chooseCodexBtn.disabled).toBe(true);
    });

    await act(async () => {
      initialManagedCliGet.resolve({
        disabled: false,
        lockedByEnv: false,
        cleanupIncomplete: false,
        hasResidualFiles: false,
      });
    });

    await waitFor(() => {
      expect(codexVersionCalls).toBe(2);
    });

    disabledByKind.codex = true;
    await act(async () => {
      for (const listener of authStateListeners) {
        listener({ agentKind: 'codex' });
      }
    });

    await act(async () => {
      pendingReconcileVersion.resolve({
        kind: 'codex',
        binaryPath: 'C:\\managed\\codex.exe',
        version: '1.0.0',
        latestVersion: null,
        updateAvailable: false,
        latestCheckFailed: false,
      });
    });

    await waitFor(() => {
      expect(chooseCodexBtn.disabled).toBe(true);
      expect(screen.getByText('settings.about.harnessUninstalledError')).toBeTruthy();
    });
  });
});
