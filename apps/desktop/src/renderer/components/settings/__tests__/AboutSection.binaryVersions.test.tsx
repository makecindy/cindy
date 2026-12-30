// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, values?: { name?: string }) => (values?.name ? `${key} ${values.name}` : key),
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => null,
}));

import { AgentVersionsRows } from '../AboutSection';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

const getBinaryVersion = vi.fn();
const getState = vi.fn();
const relaunchForHarnessUpdate = vi.fn();
const prepareHarnessUpdate = vi.fn();
const anyActivityBlockingRelaunch = vi.fn();

type Online = { latestVersion: string; updateAvailable: boolean } | 'failed' | null;

function versionResult(kind: string, options: { checkLatest?: boolean } | undefined, online: Online) {
  const local = { kind, binaryPath: `/${kind}`, version: '1.0.0', latestCheckFailed: false };
  if (!options?.checkLatest || !online) return { ...local, latestVersion: null, updateAvailable: false };
  if (online === 'failed') return { ...local, latestVersion: null, updateAvailable: false, latestCheckFailed: true };
  return { ...local, ...online };
}

const CODEX_UPDATE = { latestVersion: '1.1.0', updateAvailable: true };

function mockOnline(byKind: Partial<Record<'claude-code' | 'codex', Online>>) {
  getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) =>
    Promise.resolve(versionResult(kind, options, byKind[kind] ?? null)),
  );
}

async function openMenu(name: 'Claude Code' | 'Codex' | 'Pi') {
  await waitFor(() => expect(screen.queryByText('settings.about.harnessChecking')).toBeNull());
  fireEvent.keyDown(screen.getByRole('button', { name: `settings.about.harnessManage ${name}` }), { key: 'ArrowDown' });
  await screen.findByRole('menu');
}

describe('AboutSection agent binary versions', () => {
  const renderRows = () =>
    render(
      <ConfirmDialogProvider>
        <AgentVersionsRows />
      </ConfirmDialogProvider>,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    prepareHarnessUpdate.mockResolvedValue({ ready: true });
    getState.mockResolvedValue({ currentVersion: '0.84.4', restartRequired: false, official: { release: null }, upstream: { release: null }, operation: null });
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    HTMLElement.prototype.scrollIntoView = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      relaunchForHarnessUpdate,
      prepareHarnessUpdate,
      anyActivityBlockingRelaunch,
      maker: {
        piKernel: { getState },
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

  it('requests and renders Claude Code, Codex, and Pi versions', async () => {
    getBinaryVersion.mockImplementation((kind: string) =>
      Promise.resolve({
        kind,
        binaryPath: `/${kind}`,
        version: kind === 'claude-code' ? '2.1.258 (Claude Code)' : 'codex-cli 0.145.0',
        latestVersion: null,
        updateAvailable: false,
        latestCheckFailed: false,
      }),
    );

    renderRows();

    await waitFor(() => expect(getBinaryVersion).toHaveBeenCalledTimes(4));
    expect(getBinaryVersion).toHaveBeenCalledWith('claude-code');
    expect(getBinaryVersion).toHaveBeenCalledWith('codex');
    expect(getBinaryVersion).toHaveBeenCalledWith('claude-code', { checkLatest: true });
    expect(getBinaryVersion).toHaveBeenCalledWith('codex', { checkLatest: true });
    expect(getState).toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByText('settings.about.claudeCodeVersionLabel')).toBeTruthy();
      expect(screen.getByText('settings.about.codexVersionLabel')).toBeTruthy();
      expect(screen.getByText('settings.about.piVersionLabel')).toBeTruthy();
      expect(screen.getByText('2.1.258')).toBeTruthy();
      expect(screen.getByText('0.145.0')).toBeTruthy();
      expect(screen.getByText('0.84.4')).toBeTruthy();
    });
  });

  it('reads Host versions without checking for updates until requested and never offers a local update', async () => {
    Object.assign(window.electronAPI, { hostClientMode: true, appDisplayVersion: '7.8.9' });
    getBinaryVersion.mockImplementation((kind: string, options?: { checkLatest?: boolean }) =>
      Promise.resolve({ ...versionResult(kind, options, CODEX_UPDATE),
        version: { 'claude-code': '1.0.1', codex: '1.0.2', pi: '1.0.3' }[kind] }),
    );
    renderRows();

    expect(screen.getByText('settings.about.desktopClientVersionLabel')).toBeTruthy();
    expect(screen.getByText('7.8.9')).toBeTruthy();
    await screen.findByText('1.0.3');
    expect(getBinaryVersion.mock.calls).toEqual([['claude-code'], ['codex'], ['pi']]);
    for (const [name, version] of [['Claude Code', '1.0.1'], ['Codex', '1.0.2'], ['Pi', '1.0.3']]) {
      expect(screen.getByText(`settings.about.hostVersionLabel ${name}`)).toBeTruthy();
      expect(screen.getByText(version)).toBeTruthy();
    }
    expect(getState).not.toHaveBeenCalled();
    await openMenu('Pi');
    const update = screen.getByRole('menuitem', { name: /harnessUpdateButton Pi/ });
    expect(update.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('settings.about.hostHarnessUpdateUnavailable')).toBeTruthy();
    fireEvent.click(update);
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessCheck' }));
    expect(getBinaryVersion).toHaveBeenCalledTimes(4);
    expect(getBinaryVersion).toHaveBeenLastCalledWith('pi', { checkLatest: true });
    await openMenu('Pi');
    expect(screen.getByRole('menuitem', { name: /harnessUpdateButton Pi.*1\.1\.0/ }).getAttribute('aria-disabled')).toBe('true');
    expect(prepareHarnessUpdate).not.toHaveBeenCalled();
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
  });

  it('uninstalls and reinstalls a managed CLI from the About menu', async () => {
    let claudeDisabled = false;
    const managedCli = vi.fn(async (kind: 'claude-code' | 'codex', action: 'get' | 'uninstall' | 'install') => {
      if (kind === 'claude-code' && action === 'uninstall') claudeDisabled = true;
      if (kind === 'claude-code' && action === 'install') claudeDisabled = false;
      return { disabled: kind === 'claude-code' ? claudeDisabled : false, lockedByEnv: false, cleanupIncomplete: false };
    });
    Object.assign(window.electronAPI, { engineRoot: { managedCli } });
    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'claude-code' && claudeDisabled) {
        return Promise.resolve({
          kind,
          binaryPath: null,
          version: null,
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
          error: 'engine_disabled',
        });
      }
      return Promise.resolve(versionResult(kind, options, null));
    });

    renderRows();
    await openMenu('Claude Code');

    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessUninstallButton Claude Code' }));
    await screen.findByText('settings.about.harnessUninstallDescription Claude Code');
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.harnessUninstallConfirm Claude Code' }));

    await waitFor(() => expect(managedCli).toHaveBeenCalledWith('claude-code', 'uninstall'));
    await screen.findByText('settings.about.version.uninstalled');

    await openMenu('Claude Code');
    expect(screen.getByText('settings.about.harnessUninstalledFootnote')).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Claude Code' }));

    await waitFor(() => expect(managedCli).toHaveBeenCalledWith('claude-code', 'install'));
    await waitFor(() => expect(screen.queryByText('settings.about.version.uninstalled')).toBeNull());
  });

  it('skips checkLatest on mount and locks reinstall when disabled by environment variable', async () => {
    const managedCli = vi.fn(async (kind: 'claude-code' | 'codex') => ({
      disabled: kind === 'claude-code',
      lockedByEnv: kind === 'claude-code',
    }));
    Object.assign(window.electronAPI, { engineRoot: { managedCli } });
    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'claude-code') {
        return Promise.resolve({
          kind,
          binaryPath: null,
          version: null,
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
          error: 'engine_disabled',
        });
      }
      return Promise.resolve(versionResult(kind, options, null));
    });

    renderRows();
    await screen.findByText('settings.about.version.uninstalled');
    expect(getBinaryVersion).not.toHaveBeenCalledWith('claude-code', { checkLatest: true });

    await openMenu('Claude Code');
    expect(screen.getByRole('menuitem', { name: 'settings.about.harnessInstallButton Claude Code' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('settings.about.harnessEnvDisabledFootnote')).toBeTruthy();
  });

  it('offers retry cleanup in disabled state when residual files remain', async () => {
    let hasResidualFiles = true;
    const managedCli = vi.fn(async (kind: 'claude-code' | 'codex', action: 'get' | 'uninstall' | 'install' | 'cleanup') => {
      if (kind === 'claude-code' && action === 'cleanup') {
        hasResidualFiles = false;
      }
      return {
        disabled: kind === 'claude-code',
        lockedByEnv: false,
        cleanupIncomplete: false,
        hasResidualFiles: kind === 'claude-code' ? hasResidualFiles : false,
      };
    });
    Object.assign(window.electronAPI, { engineRoot: { managedCli } });
    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'claude-code') {
        return Promise.resolve({
          kind,
          binaryPath: null,
          version: null,
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
          error: 'engine_disabled',
        });
      }
      return Promise.resolve(versionResult(kind, options, null));
    });

    renderRows();
    await screen.findByText('settings.about.version.uninstalled');

    await openMenu('Claude Code');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' }));

    await waitFor(() => expect(managedCli).toHaveBeenCalledWith('claude-code', 'cleanup'));
    await openMenu('Claude Code');
    expect(screen.queryByRole('menuitem', { name: 'settings.about.harnessCleanupResidualButton' })).toBeNull();
  });

  it('shows the existing not-ready state when Pi is unavailable', async () => {
    getState.mockResolvedValue({ currentVersion: null, restartRequired: false, official: { release: null }, upstream: { release: null }, operation: null });
    mockOnline({});

    renderRows();

    await waitFor(() => expect(screen.getByText('settings.about.version.notReady')).toBeTruthy());
  });

  it('shows the local version while the online comparison is still checking', async () => {
    getBinaryVersion.mockImplementation((kind: string, options?: { checkLatest?: boolean }) =>
      options?.checkLatest ? new Promise(() => {}) : Promise.resolve(versionResult(kind, options, null)),
    );

    renderRows();

    await waitFor(() => expect(screen.getAllByText('1.0.0')).toHaveLength(2));
    expect(screen.queryByText('settings.about.version.loading')).toBeNull();
    expect(screen.getAllByText('settings.about.harnessChecking')).toHaveLength(2);
  });

  it('keeps Pi-style collapsed rows and marks only the harness Main reports as newer', async () => {
    mockOnline({ 'claude-code': { latestVersion: '0.9.0', updateAvailable: false }, codex: CODEX_UPDATE });

    renderRows();

    await screen.findByText('settings.about.harnessUpdateAvailable');
    expect(screen.getAllByText('settings.about.harnessUpdateAvailable')).toHaveLength(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByText('1.1.0')).toBeNull();

    await openMenu('Codex');
    const codexUpdate = screen.getByRole('menuitem', { name: /harnessUpdateButton Codex.*1\.1\.0/ });
    expect(codexUpdate.getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByText('settings.about.harnessCheckedAt')).toBeTruthy();
  });

  it('disables the update action when the channel has no newer version', async () => {
    mockOnline({ 'claude-code': { latestVersion: '0.9.0', updateAvailable: false } });

    renderRows();
    await openMenu('Claude Code');

    const update = screen.getByRole('menuitem', { name: /harnessUpdateButton Claude Code.*0\.9\.0/ });
    expect(update.getAttribute('aria-disabled')).toBe('true');
  });

  it('reports a failed online check inline and keeps the local version', async () => {
    mockOnline({ codex: 'failed' });

    renderRows();

    await screen.findByText('settings.about.harnessCheckFailed');
    expect(screen.getAllByText('settings.about.harnessCheckFailed')).toHaveLength(1);
    expect(screen.getAllByText('1.0.0')).toHaveLength(2);
    const status = screen.getByRole('status');
    expect(status.className).toContain('min-w-0');
    expect(status.className).not.toContain('shrink-0');
    expect(status.querySelector('.break-words')).toBeTruthy();
    expect(status.closest('[class*="overflow-hidden"]')).toBeTruthy();

    await openMenu('Codex');
    expect(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex.*—/ }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('settings.about.harnessCheckedAt')).toBeNull();
  });

  it('disables update while a later check is still in flight', async () => {
    mockOnline({ codex: CODEX_UPDATE });

    renderRows();
    await screen.findByText('settings.about.harnessUpdateAvailable');

    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'codex' && options?.checkLatest) return new Promise(() => {});
      return Promise.resolve(versionResult(kind, options, null));
    });
    await openMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessCheck' }));

    await screen.findByText('settings.about.harnessChecking');
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.about.harnessManage Codex' }), { key: 'ArrowDown' });
    await screen.findByRole('menu');
    expect(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex.*1\.1\.0/ }).getAttribute('aria-disabled')).toBe('true');
  });

  it('checks again from the menu, keeps the last version, and disables update when that check fails', async () => {
    mockOnline({ codex: CODEX_UPDATE });

    renderRows();
    await screen.findByText('settings.about.harnessUpdateAvailable');

    mockOnline({ codex: 'failed' });
    await openMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessCheck' }));

    await screen.findByText('settings.about.harnessCheckFailed');
    expect(getBinaryVersion.mock.calls.filter(([kind, options]) => kind === 'codex' && options?.checkLatest)).toHaveLength(2);
    await openMenu('Codex');
    expect(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex.*1\.1\.0/ }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('settings.about.harnessCheckedAt')).toBeTruthy();
  });

  it('disables update when a later check rejects before returning a result', async () => {
    mockOnline({ codex: CODEX_UPDATE });

    renderRows();
    await screen.findByText('settings.about.harnessUpdateAvailable');

    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'codex' && options?.checkLatest) return Promise.reject(new Error('ipc closed'));
      return Promise.resolve(versionResult(kind, options, null));
    });
    await openMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: 'settings.about.harnessCheck' }));

    await screen.findByText('settings.about.harnessCheckFailed');
    await openMenu('Codex');
    expect(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex.*1\.1\.0/ }).getAttribute('aria-disabled')).toBe('true');
  });

  it('applies a hot-updated harness in place without opening a restart confirmation', async () => {
    let codexVersion = '1.0.0';
    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      const local = { kind, binaryPath: `/${kind}/${codexVersion}`, version: kind === 'codex' ? codexVersion : '1.0.0', latestCheckFailed: false };
      if (!options?.checkLatest || kind !== 'codex') return Promise.resolve({ ...local, latestVersion: null, updateAvailable: false });
      return Promise.resolve({
        ...local,
        latestVersion: '1.1.0',
        updateAvailable: codexVersion !== '1.1.0',
      });
    });
    prepareHarnessUpdate.mockImplementationOnce(async () => {
      codexVersion = '1.1.0';
      return { ready: true, applied: true };
    });

    renderRows();
    await screen.findByText('settings.about.harnessUpdateAvailable');
    await openMenu('Codex');

    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    await waitFor(() => expect(screen.getByText('1.1.0')).toBeTruthy());
    expect(prepareHarnessUpdate).toHaveBeenCalledExactlyOnceWith('codex', '1.1.0');
    expect(screen.queryByText('settings.about.harnessUpdateDescription Codex')).toBeNull();
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
  });

  it('requires confirmation and relaunches only for the confirmed harness', async () => {
    mockOnline({ codex: { ...CODEX_UPDATE, latestVersion: 'v1.1.0' } });
    relaunchForHarnessUpdate.mockResolvedValue({ accepted: true });

    renderRows();
    await openMenu('Codex');

    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    await screen.findByText('settings.about.harnessUpdateDescription Codex');
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
    expect(prepareHarnessUpdate).toHaveBeenCalledExactlyOnceWith('codex', 'v1.1.0');
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.harnessUpdateConfirm Codex' }));
    await waitFor(() => expect(relaunchForHarnessUpdate).toHaveBeenCalledExactlyOnceWith('codex', 'v1.1.0'));
  });

  it('shows preparation before asking to restart and permits a retry after download failure', async () => {
    mockOnline({ codex: CODEX_UPDATE });
    const preparation = Promise.withResolvers<{ ready: true }>();
    prepareHarnessUpdate.mockReturnValueOnce(preparation.promise);
    renderRows();
    await openMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    await screen.findByText('settings.about.piKernel.download');
    expect(screen.queryByText('settings.about.harnessUpdateDescription Codex')).toBeNull();
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
    preparation.reject(new Error('download failed'));
    await waitFor(() => expect(screen.queryByText('settings.about.piKernel.download')).toBeNull());
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
    await openMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    await screen.findByText('settings.about.harnessUpdateDescription Codex');
    expect(prepareHarnessUpdate).toHaveBeenCalledTimes(2);
  });

  it('does not open a restart confirmation after the settings row was unmounted during preparation', async () => {
    mockOnline({ codex: CODEX_UPDATE });
    const preparation = Promise.withResolvers<{ ready: true }>();
    prepareHarnessUpdate.mockReturnValueOnce(preparation.promise);
    const rendered = renderRows();
    await openMenu('Codex');
    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    await screen.findByText('settings.about.piKernel.download');
    rendered.unmount();
    preparation.resolve({ ready: true });
    await preparation.promise;
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
  });

  it('asks again before a harness restart would interrupt in-flight work', async () => {
    mockOnline({ codex: CODEX_UPDATE });
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    relaunchForHarnessUpdate.mockResolvedValue({ accepted: true });

    renderRows();
    await openMenu('Codex');

    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.harnessUpdateConfirm Codex' }));
    await screen.findByText('settings.about.harnessUpdateBusyDescription Codex');
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'settings.about.harnessUpdateConfirm Codex' }));
    await waitFor(() => expect(relaunchForHarnessUpdate).toHaveBeenCalledExactlyOnceWith('codex', '1.1.0'));
  });

  it('preserves a previously known version when a later checkLatest re-probe fails transiently', async () => {
    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'claude-code' && options?.checkLatest) {
        return Promise.resolve({
          kind,
          binaryPath: '/claude-code',
          version: null,
          error: '/claude-code --version timed out after 20000ms (SIGTERM)',
          latestVersion: '2.2.0',
          updateAvailable: false,
          latestCheckFailed: false,
        });
      }
      return Promise.resolve({
        ...versionResult(kind, options, null),
        version: kind === 'claude-code' ? '2.1.337 (Claude Code)' : 'codex-cli 0.174.0',
      });
    });

    renderRows();

    await screen.findByText('settings.about.harnessCheckFailed');
    expect(screen.getByText('2.1.337')).toBeTruthy();
    expect(screen.queryByText('settings.about.version.unknown')).toBeNull();
  });

  it('transitions to notReady when checkLatest reports binary_not_ready', async () => {
    getBinaryVersion.mockImplementation((kind: 'claude-code' | 'codex', options?: { checkLatest?: boolean }) => {
      if (kind === 'claude-code' && options?.checkLatest) {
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
      return Promise.resolve({
        ...versionResult(kind, options, null),
        version: kind === 'claude-code' ? '2.1.337 (Claude Code)' : 'codex-cli 0.174.0',
      });
    });

    renderRows();

    await screen.findByText('settings.about.version.notReady');
    expect(screen.queryByText('2.1.337')).toBeNull();
  });

  it('does not relaunch when the busy probe fails and the interruption warning is declined', async () => {
    mockOnline({ codex: CODEX_UPDATE });
    anyActivityBlockingRelaunch.mockRejectedValue(new Error('ipc channel closed'));

    renderRows();
    await openMenu('Codex');

    fireEvent.click(screen.getByRole('menuitem', { name: /harnessUpdateButton Codex/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.harnessUpdateConfirm Codex' }));
    await screen.findByText('settings.about.harnessUpdateBusyDescription Codex');
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.harnessUpdateCancel' }));
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalled());
    expect(relaunchForHarnessUpdate).not.toHaveBeenCalled();
  });
});
