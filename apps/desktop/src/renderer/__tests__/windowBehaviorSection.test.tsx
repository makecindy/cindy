// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AwayFromComputerSection } from '@/components/settings/AwayFromComputerSection';
import { awayFromComputerSettings } from '@/components/settings/AwayFromComputerSection.settings-search';
import { SettingsSearchNavigationContext } from '@/components/settings/SettingsSearchNavigation';
import { takeShortcutRecordingRequest } from '@/lib/shortcutRecordingRequest';
import { WindowBehaviorSection } from '@/components/settings/WindowBehaviorSection';
import { windowBehaviorSettings } from '@/components/settings/WindowBehaviorSection.settings-search';
import type { LoginItemState } from '../../shared/loginItem';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useKeepAwakeSetting', () => ({
  useKeepAwakeSetting: () => ({ keepAwake: false, setKeepAwake: vi.fn() }),
}));

const awayGuard = vi.hoisted(() => ({
  available: true,
  state: { available: true, enabled: false, delaySeconds: null, permission: 'granted' } as {
    available: boolean;
    enabled: boolean;
    delaySeconds: null;
    permission: string;
  },
  busy: false,
  preview: null,
  setEnabled: () => {},
  setDelay: () => {},
  startPreview: () => {},
}));
vi.mock('@/hooks/useAwayGuardSetting', () => ({ useAwayGuardSetting: () => awayGuard }));

const shortcutStore = vi.hoisted(() => ({
  combos: [] as { code: string; ctrl: boolean; meta: boolean; alt: boolean; shift: boolean }[],
  failures: [] as string[],
}));
vi.mock('@/lib/appShortcutStore', () => ({
  getAppShortcutCombos: () => shortcutStore.combos,
  getAppShortcutGlobalFailures: () => shortcutStore.failures,
  getAppShortcutLinuxX11: () => false,
  getAppShortcutOverrides: () => ({}),
  getAppShortcutPlatform: () => window.electronAPI?.platform ?? 'darwin',
  subscribeAppShortcuts: () => () => {},
}));

vi.mock('@/hooks/useSwallowActivationClickSettings', () => ({
  useSwallowActivationClickSettings: () => ({ enabled: false, setEnabled: vi.fn() }),
}));

function installWindowBehaviorApi(platform: 'darwin' | 'linux' | 'win32', hostOwned = false) {
  const getLoginItem = vi.fn(async (): Promise<LoginItemState> => ({
    available: true,
    enabled: false,
    requiresApproval: false,
  }));
  const setLoginItem = vi.fn(async (enabled: boolean): Promise<LoginItemState> => ({
    available: true,
    enabled,
    requiresApproval: false,
  }));
  const getWindowsCloseBehavior = vi.fn(async () => 'tray' as const);
  const setWindowsCloseBehavior = vi.fn(async (behavior: 'quit' | 'tray') => behavior);
  const getLinuxCloseBehavior = vi.fn(async () => 'minimize' as const);
  const setLinuxCloseBehavior = vi.fn(async (behavior: 'quit' | 'minimize') => behavior);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform,
      hostSettings: { hostOwned },
      windowBehavior: {
        getLoginItem,
        setLoginItem,
        getWindowsCloseBehavior,
        setWindowsCloseBehavior,
        getLinuxCloseBehavior,
        setLinuxCloseBehavior,
      },
    } as unknown as Window['electronAPI'],
  });
  return {
    getLoginItem,
    setLoginItem,
    getWindowsCloseBehavior,
    setWindowsCloseBehavior,
    getLinuxCloseBehavior,
    setLinuxCloseBehavior,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as Partial<Window>).electronAPI;
});

describe('WindowBehaviorSection login startup', () => {
  const label = 'settings.windowBehavior.loginItem.label';

  it('binds each rendered behavior switch to its own searchable definition', async () => {
    installWindowBehaviorApi('darwin');
    window.electronAPI.windowBehavior.getMenubarState = vi.fn().mockResolvedValue({ available: true, enabled: true });
    render(<WindowBehaviorSection />);
    await screen.findByRole('switch', { name: windowBehaviorSettings.menubarLabel.titleKey });
    for (const definition of [windowBehaviorSettings.loginItemLabel,
      windowBehaviorSettings.menubarLabel, windowBehaviorSettings.swallowActivationClickLabel]) {
      const control = document.getElementById(definition.targetId)?.querySelector('[role="switch"]');
      expect(control?.getAttribute('data-setting-id')).toBe(definition.id);
    }
  });

  it.each(['win32', 'darwin', 'linux'] as const)(
    'starts off on %s and saves explicit on/off choices',
    async (platform) => {
      const api = installWindowBehaviorApi(platform);
      render(<WindowBehaviorSection />);
      const toggle = screen.getByRole('switch', { name: label });
      await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(api.setLoginItem).not.toHaveBeenCalled();
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
      expect(api.setLoginItem).toHaveBeenLastCalledWith(true);
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
      expect(api.setLoginItem).toHaveBeenLastCalledWith(false);
    },
  );

  it('does not expose or query login startup on a managed Linux cloud instance', async () => {
    const api = installWindowBehaviorApi('linux', true);
    render(<WindowBehaviorSection />);
    expect(screen.queryByRole('switch', { name: label })).toBeNull();
    expect(api.getLoginItem).not.toHaveBeenCalled();
    await act(async () => {});
  });

  it('explains a disabled switch when the Linux installation cannot start at login', async () => {
    const api = installWindowBehaviorApi('linux');
    api.getLoginItem.mockResolvedValue({
      available: false,
      unavailableReason: 'installation',
      enabled: false,
      requiresApproval: false,
    });
    render(<WindowBehaviorSection />);
    expect(await screen.findByText('settings.windowBehavior.loginItem.installation')).toBeTruthy();
    expect(screen.getByRole('switch', { name: label }).hasAttribute('disabled')).toBe(true);
  });

  it('keeps the development-build control disabled without an installation hint', async () => {
    const api = installWindowBehaviorApi('win32');
    api.getLoginItem.mockResolvedValue({
      available: false,
      unavailableReason: 'development',
      enabled: false,
      requiresApproval: false,
    });
    render(<WindowBehaviorSection />);
    await act(async () => {});
    expect(screen.queryByText('settings.windowBehavior.loginItem.development')).toBeNull();
    expect(screen.getByRole('switch', { name: label }).hasAttribute('disabled')).toBe(true);
  });

  it('shows pending macOS approval and lets the user cancel registration', async () => {
    const api = installWindowBehaviorApi('darwin');
    api.getLoginItem.mockResolvedValue({ available: true, enabled: false, requiresApproval: true });
    render(<WindowBehaviorSection />);
    await screen.findByText('settings.windowBehavior.loginItem.requiresApproval');
    const toggle = screen.getByRole('switch', { name: label });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(api.setLoginItem).toHaveBeenCalledWith(false);
  });

  it('reloads system changes when returning to the window', async () => {
    const api = installWindowBehaviorApi('win32');
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    let finish!: (state: LoginItemState) => void;
    api.getLoginItem.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.focus(window);
    expect(toggle.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByText('settings.windowBehavior.loginItem.loading')).toBeNull();
    fireEvent.click(toggle);
    expect(api.setLoginItem).not.toHaveBeenCalled();
    await act(async () => finish({ available: true, enabled: true, requiresApproval: false }));
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(toggle.hasAttribute('disabled')).toBe(false);
  });

  it('shows read failure instead of presenting an editable default', async () => {
    const api = installWindowBehaviorApi('win32');
    api.getLoginItem.mockRejectedValue(new Error('unavailable'));
    render(<WindowBehaviorSection />);
    await screen.findByText('settings.windowBehavior.loginItem.loadFailed');
    expect(screen.getByRole('switch', { name: label }).hasAttribute('disabled')).toBe(true);
  });

  it('re-reads actual state after a rejected save and lets the user retry', async () => {
    const api = installWindowBehaviorApi('win32');
    api.setLoginItem.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] refused'));
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    await screen.findByText('settings.windowBehavior.loginItem.notApplied');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.hasAttribute('disabled')).toBe(false);
    expect(api.getLoginItem).toHaveBeenCalledTimes(2);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });

  it('locks the switch and ignores focus refreshes while saving', async () => {
    const api = installWindowBehaviorApi('win32');
    let finish!: (state: LoginItemState) => void;
    api.setLoginItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    expect(toggle.hasAttribute('disabled')).toBe(true);
    fireEvent.focus(window);
    fireEvent.click(toggle);
    expect(api.getLoginItem).toHaveBeenCalledTimes(1);
    expect(api.setLoginItem).toHaveBeenCalledTimes(1);
    await act(async () => finish({ available: true, enabled: true, requiresApproval: false }));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });
});

describe('WindowBehaviorSection close behavior', () => {
  it('shows minimize and quit on Linux and persists Linux choices', async () => {
    const api = installWindowBehaviorApi('linux');

    render(<WindowBehaviorSection />);

    expect(await screen.findByText('settings.windowBehavior.closeBehavior.label')).toBeTruthy();
    expect(api.getLinuxCloseBehavior).toHaveBeenCalledTimes(1);
    expect(api.getWindowsCloseBehavior).not.toHaveBeenCalled();
    expect(
      screen.getByRole('radio', { name: 'settings.windowBehavior.closeBehavior.minimize' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('radio', { name: 'settings.windowBehavior.closeBehavior.tray' }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.windowBehavior.closeBehavior.quit' }),
    );

    await waitFor(() => expect(api.setLinuxCloseBehavior).toHaveBeenCalledWith('quit'));
    expect(api.setWindowsCloseBehavior).not.toHaveBeenCalled();

    const swallowControl = document
      .getElementById(windowBehaviorSettings.swallowActivationClickLabel.targetId)
      ?.querySelector('[role="switch"]');
    expect(swallowControl?.getAttribute('data-setting-id')).toBe(
      windowBehaviorSettings.swallowActivationClickLabel.id,
    );
    expect(screen.queryByText('settings.windowBehavior.macRestartNote')).toBeNull();
  });

  it('shows Linux tray quota card toggle only when StatusNotifierWatcher tray panel is available', async () => {
    installWindowBehaviorApi('linux');
    const { windowBehavior } = window.electronAPI;
    windowBehavior.getMenubarState = vi.fn().mockResolvedValue({ available: true, enabled: true });
    windowBehavior.setMenubarEnabled = vi.fn(async (enabled) => ({ available: true, enabled }));

    render(<WindowBehaviorSection />);

    const card = await screen.findByRole('switch', {
      name: windowBehaviorSettings.linuxTrayCardLabel.titleKey,
    });
    expect(card.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.queryByRole('switch', { name: windowBehaviorSettings.menubarLabel.titleKey }),
    ).toBeNull();
    expect(
      screen.queryByRole('switch', { name: windowBehaviorSettings.trayCardLabel.titleKey }),
    ).toBeNull();
    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('aria-checked')).toBe('false'));
    expect(windowBehavior.setMenubarEnabled).toHaveBeenCalledWith(false);
  });

  it('keeps tray and quit on Windows', async () => {
    const api = installWindowBehaviorApi('win32');
    const { windowBehavior } = window.electronAPI;
    windowBehavior.getMenubarState = vi.fn().mockResolvedValue({ available: true, enabled: true });
    windowBehavior.setMenubarEnabled = vi.fn(async (enabled) => ({ available: true, enabled }));

    render(<WindowBehaviorSection />);

    const card = await screen.findByRole('switch', { name: windowBehaviorSettings.trayCardLabel.titleKey });
    expect(card.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('aria-checked')).toBe('false'));
    expect(windowBehavior.setMenubarEnabled).toHaveBeenCalledWith(false);

    expect(await screen.findByText('settings.windowBehavior.closeBehavior.label')).toBeTruthy();
    expect(api.getWindowsCloseBehavior).toHaveBeenCalledTimes(1);
    expect(api.getLinuxCloseBehavior).not.toHaveBeenCalled();
    expect(
      screen.getByRole('radio', { name: 'settings.windowBehavior.closeBehavior.tray' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('radio', { name: 'settings.windowBehavior.closeBehavior.minimize' }),
    ).toBeNull();
  });

  it('keeps close behavior settings hidden on macOS', async () => {
    installWindowBehaviorApi('darwin');

    render(<WindowBehaviorSection />);

    expect(screen.queryByText('settings.windowBehavior.closeBehavior.label')).toBeNull();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'settings.windowBehavior.loginItem.label' }).hasAttribute('disabled')).toBe(false));
  });
});

describe('AwayFromComputerSection', () => {
  it.each([false, true])('shows keep-awake as included when the privacy screen is %s', (enabled) => {
    awayGuard.state = { ...awayGuard.state, enabled };
    render(<AwayFromComputerSection />);
    const keepAwake = document
      .getElementById(awayFromComputerSettings.devicesKeepAwake.targetId)
      ?.querySelector('[role="switch"]');
    expect(keepAwake?.getAttribute('aria-checked')).toBe(String(enabled));
    expect(keepAwake?.hasAttribute('disabled')).toBe(enabled);
    expect(screen.queryByText('settings.devices.keepAwakeIncluded') !== null).toBe(enabled);
    expect(document.getElementById(awayFromComputerSettings.awayGuardDelay.targetId) !== null).toBe(
      enabled,
    );
  });
});

describe('AwayFromComputerSection privacy screen shortcut', () => {
  const L = { code: 'KeyL', ctrl: true, meta: true, alt: false, shift: false };
  const installMac = (osRelease: string) => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { platform: 'darwin', osRelease } as unknown as Window['electronAPI'],
    });
  };
  function Location() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname + location.search}</output>;
  }
  const renderSection = () => render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route path="*" element={<><AwayFromComputerSection /><Location /></>} />
      </Routes>
    </MemoryRouter>,
  );
  const row = () => document.getElementById(awayFromComputerSettings.awayGuardShortcut.targetId);

  beforeEach(() => {
    shortcutStore.combos = [];
    shortcutStore.failures = [];
    awayGuard.preview = null;
    awayGuard.state = { available: true, enabled: false, delaySeconds: null, permission: 'granted' };
  });

  it('shows the bound shortcut with the automatic privacy screen off and opens it on the shortcuts page', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    renderSection();
    expect(row()?.textContent).toContain('settings.windowBehavior.awayGuard.shortcut.label');
    fireEvent.click(screen.getByRole('button', { name: 'settings.windowBehavior.awayGuard.shortcut.change' }));
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=shortcuts&section=shortcuts.away-guard');
    expect(takeShortcutRecordingRequest()).toBe('away-guard');
  });

  it('offers to set a shortcut when none is bound and reports a shortcut another app holds', () => {
    installMac('24.0.0');
    renderSection();
    expect(row()?.textContent).toContain('settings.shortcuts.none');
    expect(screen.getByRole('button', { name: 'settings.windowBehavior.awayGuard.shortcut.set' })).toBeTruthy();
    cleanup();
    shortcutStore.combos = [L];
    shortcutStore.failures = ['away-guard'];
    renderSection();
    expect(row()?.textContent).toContain('settings.shortcuts.errors.globalOccupied');
  });

  it('does not raise a permission error for the shortcut alone while the automatic privacy screen is off', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    awayGuard.preview = 'idle' as never;
    awayGuard.state = { ...awayGuard.state, permission: 'missing' };
    renderSection();
    expect(row()).not.toBeNull();
    expect(screen.queryByText('settings.windowBehavior.awayGuard.permissionMissing')).toBeNull();
  });

  it.each([false, true])('explains the Touch ID and ⌃⌘Q takeover whether or not the automatic privacy screen is %s', (enabled) => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    awayGuard.state = { ...awayGuard.state, enabled };
    renderSection();
    expect(screen.getByText('settings.windowBehavior.awayGuard.shortcut.lockKeys')).toBeTruthy();
  });

  it('shows the permission notice on the shortcut row after the shortcut was refused for permission', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    awayGuard.preview = 'idle' as never;
    awayGuard.state = { ...awayGuard.state, permission: 'missing', shortcutNeedsPermission: true } as typeof awayGuard.state;
    renderSection();
    expect(row()?.textContent).toContain('settings.windowBehavior.awayGuard.permissionMissing');
    expect(screen.getAllByText('settings.windowBehavior.awayGuard.permissionMissing')).toHaveLength(1);
  });

  it('shows the permission notice on the shortcut row when opened from the shortcuts page', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    awayGuard.preview = 'idle' as never;
    awayGuard.state = { ...awayGuard.state, permission: 'missing' };
    render(
      <SettingsSearchNavigationContext.Provider value={{ entry: awayFromComputerSettings.awayGuardShortcut, activation: 1 }}>
        <MemoryRouter>
          <AwayFromComputerSection />
        </MemoryRouter>
      </SettingsSearchNavigationContext.Provider>,
    );
    expect(row()?.textContent).toContain('settings.windowBehavior.awayGuard.permissionMissing');
  });

  it('hides the shortcut row before macOS 14', () => {
    installMac('22.6.0');
    shortcutStore.combos = [L];
    renderSection();
    expect(row()).toBeNull();
  });
});
