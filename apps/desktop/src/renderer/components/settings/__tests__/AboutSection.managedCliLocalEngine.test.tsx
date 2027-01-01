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

  describe.each([
    ['claude-code', 'Claude Code'],
    ['codex', 'Codex'],
  ] as const)('leaving and reopening the page while %s is reinstalling', (kind, name) => {
    const versionRow = () =>
      screen.getByRole('button', { name: `settings.about.harnessManage ${name}` }).closest('div')!;

    async function leaveDuringInstallAndReopen({
      settleBeforeStatusRead,
      probeError = 'binary_not_ready',
      leftoverVersion,
      holdStatusRead,
    }: {
      settleBeforeStatusRead?: 'success' | 'failure';
      probeError?: string;
      leftoverVersion?: string;
      holdStatusRead?: Promise<void>;
    } = {}) {
      const completion = Promise.withResolvers<{ disabled: boolean; lockedByEnv: boolean }>();
      let installing = false;
      let ready = false;
      let pendingSettle = settleBeforeStatusRead;
      disabledByKind[kind] = true;
      const finishInstall = () => {
        ready = true;
        for (const listener of authStateListeners) listener({ agentKind: kind });
        installing = false;
        completion.resolve({ disabled: false, lockedByEnv: false });
      };
      const failInstall = () => {
        installing = false;
        disabledByKind[kind] = true;
        completion.reject(new Error('managed cli install failed'));
      };
      const baseManagedCli = managedCli.getMockImplementation()!;
      managedCli.mockImplementation((target: ManagedKind, action: string) => {
        if (target !== kind) return baseManagedCli(target, action);
        if (action === 'install') {
          if (installing) return Promise.reject(new Error('managed cli operation already in progress'));
          installing = true;
          disabledByKind[kind] = false;
          return completion.promise;
        }
        if (action === 'wait-install' && installing) return completion.promise;
        if (pendingSettle && installing) {
          const outcome = pendingSettle;
          pendingSettle = undefined;
          if (outcome === 'success') finishInstall();
          else failInstall();
        }
        const snapshot = () => ({
          disabled: disabledByKind[kind],
          lockedByEnv: false,
          hasResidualFiles: false,
          ...(installing ? { installing: true } : {}),
        });
        return installing && holdStatusRead ? holdStatusRead.then(snapshot) : Promise.resolve(snapshot());
      });
      const baseGetBinaryVersion = getBinaryVersion.getMockImplementation()!;
      getBinaryVersion.mockImplementation((target: ManagedKind, options?: { checkLatest?: boolean }) =>
        target === kind && !ready && !disabledByKind[kind]
          ? Promise.resolve({
              kind,
              binaryPath: null,
              version: leftoverVersion ?? null,
              ...(leftoverVersion ? {} : { error: probeError }),
              latestVersion: leftoverVersion && options?.checkLatest ? '1.0.0' : null,
              updateAvailable: Boolean(leftoverVersion && options?.checkLatest),
              latestCheckFailed: false,
            })
          : baseGetBinaryVersion(target, options),
      );

      const firstPage = renderAbout();
      await waitFor(() => expect(versionRow().textContent).toContain('settings.about.version.uninstalled'));
      await openHarnessMenu(name);
      fireEvent.click(screen.getByRole('menuitem', { name: `settings.about.harnessInstallButton ${name}` }));
      await waitFor(() => expect(managedCli).toHaveBeenCalledWith(kind, 'install'));
      firstPage.unmount();

      renderAbout();
      if (!settleBeforeStatusRead && !leftoverVersion) {
        await waitFor(() =>
          expect(versionRow().textContent).toContain(
            probeError === 'binary_not_ready' ? 'settings.about.version.notReady' : 'settings.about.version.unknown',
          ),
        );
      }

      return {
        succeed: () => act(async () => finishInstall()),
        fail: () => act(async () => failInstall()),
      };
    }

    it('shows the installed version once the install succeeds', async () => {
      const install = await leaveDuringInstallAndReopen();
      await install.succeed();

      await waitFor(() => expect(versionRow().textContent).toContain('1.0.0'));
      expect(versionRow().textContent).not.toContain('settings.about.harnessInstalling');
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(`settings.about.harnessInstalledToast ${name}`);
    });

    it('returns to uninstalled and offers the install again once the install fails', async () => {
      const install = await leaveDuringInstallAndReopen();
      await install.fail();

      await waitFor(() => expect(versionRow().textContent).toContain('settings.about.version.uninstalled'));
      expect(versionRow().textContent).not.toContain('settings.about.harnessInstalling');
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(`settings.about.harnessInstallFailed ${name}`);
      await openHarnessMenu(name);
      expect(
        screen
          .getByRole('menuitem', { name: `settings.about.harnessInstallButton ${name}` })
          .getAttribute('aria-disabled'),
      ).not.toBe('true');
    });

    it.each([
      ['success', '1.0.0'],
      ['failure', 'settings.about.version.uninstalled'],
    ] as const)('shows the real result when the install ends in %s while the page is still loading', async (outcome, shown) => {
      await leaveDuringInstallAndReopen({ settleBeforeStatusRead: outcome });

      await waitFor(() => expect(versionRow().textContent).toContain(shown));
      expect(versionRow().textContent).not.toContain('settings.about.harnessInstalling');
    });

    it.each([
      ['success', '1.0.0'],
      ['failure', 'settings.about.version.uninstalled'],
    ] as const)('follows the install to %s when leftover engine files fail the version check', async (outcome, shown) => {
      const install = await leaveDuringInstallAndReopen({ probeError: 'spawn EACCES' });
      await waitFor(() => expect(versionRow().textContent).toContain('settings.about.harnessInstalling'));
      await (outcome === 'success' ? install.succeed() : install.fail());

      await waitFor(() => expect(versionRow().textContent).toContain(shown));
      expect(versionRow().textContent).not.toContain('settings.about.harnessInstalling');
    });

    it('replaces the leftover version when the install finishes before the page asks about it', async () => {
      await leaveDuringInstallAndReopen({ settleBeforeStatusRead: 'success', leftoverVersion: '0.9.0' });

      await waitFor(() => expect(versionRow().textContent).toContain('1.0.0'));
      expect(versionRow().textContent).not.toContain('0.9.0');
    });

    it('drops an uninstall confirmed after the page has caught up with the running install', async () => {
      const statusRead = Promise.withResolvers<void>();
      const install = await leaveDuringInstallAndReopen({ holdStatusRead: statusRead.promise });
      await openHarnessMenu(name);
      fireEvent.click(screen.getByRole('menuitem', { name: `settings.about.harnessUninstallButton ${name}` }));
      const confirm = await screen.findByRole('button', { name: `settings.about.harnessUninstallConfirm ${name}` });

      await act(async () => statusRead.resolve());
      await waitFor(() => expect(managedCli).toHaveBeenCalledWith(kind, 'wait-install'));
      await act(async () => {
        fireEvent.click(confirm);
      });

      expect(managedCli).not.toHaveBeenCalledWith(kind, 'uninstall');
      expect(versionRow().textContent).toContain('settings.about.harnessInstalling');
      await install.succeed();
      await waitFor(() => expect(versionRow().textContent).toContain('1.0.0'));
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(`settings.about.harnessInstalledToast ${name}`);
    });

    it('drops an update confirmed after the page has caught up with the running install', async () => {
      const statusRead = Promise.withResolvers<void>();
      const relaunchForHarnessUpdate = vi.fn(async () => {});
      Object.assign((window as unknown as { electronAPI: object }).electronAPI, {
        prepareHarnessUpdate: vi.fn(async () => ({ applied: false })),
        anyActivityBlockingRelaunch: vi.fn(async () => false),
        relaunchForHarnessUpdate,
      });
      const install = await leaveDuringInstallAndReopen({
        leftoverVersion: '0.9.0',
        holdStatusRead: statusRead.promise,
      });
      await waitFor(() => expect(versionRow().textContent).toContain('settings.about.harnessUpdateAvailable'));
      await openHarnessMenu(name);
      fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`harnessUpdateButton ${name}`) }));
      const confirm = await screen.findByRole('button', { name: `settings.about.harnessUpdateConfirm ${name}` });

      await act(async () => statusRead.resolve());
      await waitFor(() => expect(managedCli).toHaveBeenCalledWith(kind, 'wait-install'));
      await act(async () => {
        fireEvent.click(confirm);
      });

      expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
      await install.succeed();
    });

    it('keeps showing the install in progress and blocks further changes until it settles', async () => {
      const install = await leaveDuringInstallAndReopen();

      await waitFor(() => expect(versionRow().textContent).toContain('settings.about.harnessInstalling'));
      await openHarnessMenu(name);
      expect(screen.queryByRole('menuitem', { name: `settings.about.harnessInstallButton ${name}` })).toBeNull();
      for (const item of screen.getAllByRole('menuitem')) {
        expect(item.getAttribute('aria-disabled')).toBe('true');
      }
      expect(managedCli.mock.calls.filter(([, action]) => action === 'install')).toHaveLength(1);
      await install.succeed();
    });
  });
});
