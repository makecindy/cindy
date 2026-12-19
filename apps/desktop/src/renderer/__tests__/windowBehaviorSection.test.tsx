// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AwayFromComputerSection } from '@/components/settings/AwayFromComputerSection';
import { awayFromComputerSettings } from '@/components/settings/AwayFromComputerSection.settings-search';
import { takeShortcutRecordingRequest } from '@/lib/shortcutRecordingRequest';
import { WindowBehaviorSection } from '@/components/settings/WindowBehaviorSection';
import { windowBehaviorSettings } from '@/components/settings/WindowBehaviorSection.settings-search';
import type { LoginItemState } from '../../shared/loginItem';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const writes = vi.hoisted(() => [] as string[]);
const keepAwakeState = vi.hoisted(() => ({ keepAwake: false, succeeds: true }));
vi.mock('@/hooks/useKeepAwakeSetting', () => ({
  useKeepAwakeSetting: () => ({
    keepAwake: keepAwakeState.keepAwake,
    setKeepAwake: async (next: boolean, options?: { announce?: boolean }) => {
      writes.push(`keepAwake:${next}:${options?.announce ?? true}`);
      return keepAwakeState.succeeds;
    },
  }),
}));

const awayGuard = vi.hoisted(() => ({
  available: true,
  readFailed: false,
  state: {
    available: true,
    enabled: false,
    delaySeconds: null,
    externalRemoteAvailable: true,
    externalRemoteEnabled: false,
    permission: 'granted',
  } as {
    available: boolean;
    enabled: boolean;
    delaySeconds: null;
    externalRemoteAvailable: boolean;
    externalRemoteEnabled: boolean;
    permission: string;
  },
  busy: false,
  preview: null,
  setEnabled: async (enabled: boolean) => { writes.push(`privacy:${enabled}`); },
  setDelay: () => {},
  setExternalRemote: vi.fn(),
  startPreview: () => {},
  refresh: vi.fn(),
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
  const option = (id: string) => document.getElementById(id);
  const ids = {
    system: awayFromComputerSettings.awayModeSystem.targetId,
    awake: awayFromComputerSettings.devicesKeepAwake.targetId,
    privacy: awayFromComputerSettings.awayGuard.targetId,
  };

  beforeEach(() => {
    writes.length = 0;
    keepAwakeState.keepAwake = false;
    keepAwakeState.succeeds = true;
    awayGuard.available = true;
    awayGuard.readFailed = false;
    awayGuard.setExternalRemote.mockClear();
    awayGuard.state = {
      available: true,
      enabled: false,
      delaySeconds: null,
      externalRemoteAvailable: true,
      externalRemoteEnabled: false,
      permission: 'granted',
    };
  });

  it.each([
    [false, false, 'system'],
    [true, false, 'awake'],
    [false, true, 'privacy'],
    [true, true, 'privacy'],
  ] as const)('with keep-awake %s and the privacy screen %s, selects %s', (keepAwake, enabled, selected) => {
    keepAwakeState.keepAwake = keepAwake;
    awayGuard.state = { ...awayGuard.state, enabled };
    render(<AwayFromComputerSection />);
    const modes = screen.getByRole('radiogroup', { name: 'settings.awayFromComputer.title' });
    expect(within(modes).getAllByRole('radio')).toHaveLength(3);
    expect(screen.queryByText('settings.devices.remotePowerControl')).toBeNull();
    for (const [mode, id] of Object.entries(ids)) {
      expect(option(id)?.getAttribute('aria-checked')).toBe(String(mode === selected));
    }
    expect(option(awayFromComputerSettings.awayGuardDelay.targetId) !== null).toBe(enabled);
    expect(option(awayFromComputerSettings.awayGuardExternalRemote.targetId) !== null).toBe(enabled);
  });

  it('toggles external remote privacy protection when available and hides it when unavailable', () => {
    awayGuard.state = {
      ...awayGuard.state,
      enabled: true,
      externalRemoteAvailable: true,
      externalRemoteEnabled: false,
    };
    const { rerender } = render(<AwayFromComputerSection />);
    const toggle = option(awayFromComputerSettings.awayGuardExternalRemote.targetId)?.querySelector('[role="switch"]');
    expect(toggle?.getAttribute('data-setting-id')).toBe(
      awayFromComputerSettings.awayGuardExternalRemote.id,
    );
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle!);
    expect(awayGuard.setExternalRemote).toHaveBeenCalledWith(true);

    awayGuard.state = {
      ...awayGuard.state,
      enabled: true,
      externalRemoteAvailable: false,
      externalRemoteEnabled: false,
    };
    rerender(<AwayFromComputerSection />);
    expect(option(awayFromComputerSettings.awayGuardExternalRemote.targetId)).toBeNull();
  });

  it('keeps the computer awake before turning the privacy screen off', async () => {
    awayGuard.state = { ...awayGuard.state, enabled: true };
    render(<AwayFromComputerSection />);
    fireEvent.click(option(ids.awake)!);
    await waitFor(() => expect(writes).toEqual(['keepAwake:true:false', 'privacy:false']));
  });

  it('keeps the privacy screen on if saving keep-awake fails when switching modes', async () => {
    keepAwakeState.succeeds = false;
    awayGuard.state = { ...awayGuard.state, enabled: true };
    render(<AwayFromComputerSection />);
    fireEvent.click(option(ids.awake)!);
    await waitFor(() => expect(writes).toEqual(['keepAwake:true:false']));
    expect(writes).not.toContain('privacy:false');

    cleanup();
    writes.length = 0;
    keepAwakeState.keepAwake = true;
    render(<AwayFromComputerSection />);
    fireEvent.click(option(ids.system)!);
    await waitFor(() => expect(writes).toEqual(['keepAwake:false:false']));
    expect(writes).not.toContain('privacy:false');
  });

  it('returns to the system behavior by turning both off', async () => {
    keepAwakeState.keepAwake = true;
    awayGuard.state = { ...awayGuard.state, enabled: true };
    render(<AwayFromComputerSection />);
    fireEvent.click(option(ids.system)!);
    await waitFor(() => expect(writes).toEqual(['keepAwake:false:false', 'privacy:false']));
  });

  it('only turns the privacy screen on when it is chosen', async () => {
    keepAwakeState.keepAwake = true;
    render(<AwayFromComputerSection />);
    fireEvent.click(option(ids.privacy)!);
    await waitFor(() => expect(writes).toEqual(['privacy:true']));
    fireEvent.click(option(ids.awake)!);
    expect(writes).toEqual(['privacy:true']);
  });

  it('moves the choice with the arrow keys', async () => {
    render(<AwayFromComputerSection />);
    fireEvent.keyDown(option(ids.system)!, { key: 'ArrowDown' });
    await waitFor(() => expect(writes).toEqual(['keepAwake:true:false']));
  });

  it('falls back to a single keep-awake switch where the privacy screen is unavailable', () => {
    awayGuard.available = false;
    render(<AwayFromComputerSection />);
    expect(screen.queryByRole('radiogroup', { name: 'settings.awayFromComputer.title' })).toBeNull();
    expect(option(awayFromComputerSettings.devicesKeepAwake.targetId)?.querySelector('[role="switch"]')).not.toBeNull();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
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
    awayGuard.available = true;
    awayGuard.readFailed = false;
    awayGuard.preview = null;
    awayGuard.state = {
      available: true,
      enabled: true,
      delaySeconds: null,
      externalRemoteAvailable: true,
      externalRemoteEnabled: false,
      permission: 'granted',
    };
  });

  it('shows no privacy screen settings until it is chosen', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    awayGuard.state = { ...awayGuard.state, enabled: false, permission: 'missing' };
    awayGuard.preview = 'idle' as never;
    renderSection();
    expect(row()).toBeNull();
    expect(document.getElementById(awayFromComputerSettings.awayGuardDelay.targetId)).toBeNull();
    expect(document.getElementById(awayFromComputerSettings.awayGuardExternalRemote.targetId)).toBeNull();
    expect(document.getElementById(awayFromComputerSettings.awayGuard.targetId)?.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('button', { name: 'settings.windowBehavior.awayGuard.preview' })).toBeNull();
    expect(screen.queryByText('settings.windowBehavior.awayGuard.permissionMissing')).toBeNull();
  });

  it('shows the shortcut with the Touch ID and ⌃⌘Q note and opens it for recording on the shortcuts page', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    renderSection();
    expect(row()?.textContent).toContain('settings.windowBehavior.awayGuard.shortcut.label');
    expect(row()?.textContent).toContain('settings.windowBehavior.awayGuard.shortcut.hint');
    expect(screen.getByRole('button', { name: 'settings.windowBehavior.awayGuard.preview' })).toBeTruthy();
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

  it('keeps the permission notice under the switch only and holds Try it now until access is granted', () => {
    installMac('24.0.0');
    shortcutStore.combos = [L];
    awayGuard.preview = 'idle' as never;
    awayGuard.state = { ...awayGuard.state, permission: 'missing' };
    renderSection();
    expect(screen.getAllByText('settings.windowBehavior.awayGuard.permissionMissing')).toHaveLength(1);
    expect(row()?.textContent).not.toContain('settings.windowBehavior.awayGuard.permissionMissing');
    expect(screen.queryByRole('button', { name: 'settings.windowBehavior.awayGuard.preview' })).toBeNull();
  });

  it('opens privacy screen settings without requesting remote daemon access', async () => {
    installMac('24.0.0');
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    const openPermission = vi.fn();
    awayGuard.preview = 'idle' as never;
    Object.assign(window.electronAPI, { openExternal, remoteDesktop: { openPermission } });
    awayGuard.state = { ...awayGuard.state, permission: 'missing' };
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'regionScreenshot.permission.openSettings' }));
    await waitFor(() => expect(awayGuard.refresh).toHaveBeenCalled());
    expect(openExternal).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    expect(openPermission).not.toHaveBeenCalled();
  });

  it('hides the shortcut row before macOS 14', () => {
    installMac('22.6.0');
    shortcutStore.combos = [L];
    renderSection();
    expect(row()).toBeNull();
  });
});
