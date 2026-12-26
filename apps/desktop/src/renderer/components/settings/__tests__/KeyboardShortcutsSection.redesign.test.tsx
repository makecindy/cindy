// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { findVoiceInputAppShortcutConflict } from '@/voice-input/appShortcutConflict';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getEffectiveAppShortcuts,
  voiceInputShortcutToAppShortcutCombo,
  type AppShortcutCombo,
  type AppShortcutId,
  type AppShortcutOverrides,
} from '../../../../shared/appShortcuts';

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const storeState = vi.hoisted(() => ({
  platform: 'darwin',
  overrides: {} as AppShortcutOverrides,
  globalFailures: [] as AppShortcutId[],
  voiceShortcut: null as import('@/voice-input/shortcut').VoiceInputShortcut | null,
  listeners: new Set<() => void>(),
}));

vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => ['A', 'B', 'Paused'].map(id => ({
    id, name: `Buddy ${id}`, status: id === 'Paused' ? 'paused' : 'active',
    sessions: [{ id: `main-${id}`, role: 'canonical', status: 'active' }],
  })),
}));
vi.mock('@/features/bots/companionCloudStore', () => ({
  useCompanionCloud: () => ({ enabled: false, demotedBotIds: [] }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.name ? `${key}:${opts.name}` : key,
  }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

vi.mock('@/lib/appShortcutStore', () => ({
  getAppShortcutCombos: (id: AppShortcutId) =>
    getEffectiveAppShortcuts(storeState.overrides, storeState.platform).get(id) ?? [],
  getAppShortcutGlobalFailures: () => storeState.globalFailures,
  getVoiceShortcutCombos: () => {
    const combo = storeState.voiceShortcut && voiceInputShortcutToAppShortcutCombo(storeState.voiceShortcut);
    return combo ? [combo] : [];
  },
  getAppShortcutOverrides: () => storeState.overrides,
  getAppShortcutPlatform: () => storeState.platform,
  getAppShortcutLinuxX11: () => false,
  getWaylandGlobalShortcutsStatus: () => ({
    isWayland: false,
    portalAvailable: false,
    triggers: {},
  }),
  subscribeAppShortcuts: (cb: () => void) => {
    storeState.listeners.add(cb);
    return () => storeState.listeners.delete(cb);
  },
}));

vi.mock('@/hooks/useVoiceInputSettings', () => ({
  getVoiceInputSettings: () => ({ shortcut: storeState.voiceShortcut }),
}));

vi.mock('@/features/skillhub/hooks/useSkillhub', () => ({
  useSkillhub: () => ({ skills: [], bootstrapped: true, refresh: vi.fn(async () => []) }),
}));

vi.mock('@/hooks/useWorkLouderCodex', async () => {
  const { WORKLOUDER_CODEX_EMPTY_DEVICE_STATE, createWorkLouderCodexDefaultSettings } =
    await import('../../../../shared/workLouderCodex');
  return {
    useWorkLouderCodex: () => ({
      state: {
        connectionStatus: 'not-detected',
        connectionReason: null,
        devicePresent: false,
        device: { ...WORKLOUDER_CODEX_EMPTY_DEVICE_STATE },
        settings: createWorkLouderCodexDefaultSettings(),
        agentSlots: [],
        taskOptions: [],
        agentSlotCount: 6,
      },
      loading: false,
      saving: false,
      error: null,
      setSettings: vi.fn(),
      resetSettings: vi.fn(),
      openInputMonitoringSettings: vi.fn(),
      reload: vi.fn(),
    }),
  };
});

vi.mock('@/hooks/useXboxGamepad', async () => {
  const { XBOX_GAMEPAD_EMPTY_DEVICE, createXboxGamepadDefaultSettings } =
    await import('../../../../shared/xboxGamepad');
  return {
    useXboxGamepad: () => ({
      state: {
        connectionStatus: 'not-detected',
        devicePresent: false,
        deviceName: null,
        device: { ...XBOX_GAMEPAD_EMPTY_DEVICE },
        settings: createXboxGamepadDefaultSettings(),
      },
      loading: false,
      saving: false,
      error: null,
      setSettings: vi.fn(),
      resetSettings: vi.fn(),
      reload: vi.fn(),
    }),
  };
});

import { KeyboardShortcutsSection } from '../KeyboardShortcutsSection';
import { SettingsSearchNavigationContext } from '../SettingsSearchNavigation';
import { requestShortcutRecording } from '@/lib/shortcutRecordingRequest';
import { MemoryRouter, useLocation } from 'react-router-dom';

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}
import { appShortcutSettings } from '../KeyboardShortcutsSection.settings-search';
import { subscribeDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import {
  getTerminalPreferCtrlShortcuts,
  setTerminalPreferCtrlShortcuts,
} from '@/lib/terminalShortcutPriority';

describe('KeyboardShortcutsSection redesign', () => {
  const setOverride = vi.fn(async (id: AppShortcutId, combo: AppShortcutCombo | null) => {
    storeState.overrides = { ...storeState.overrides, [id]: combo };
    storeState.listeners.forEach((l) => l());
    return { overrides: storeState.overrides };
  });
  const resetAll = vi.fn(async () => {
    storeState.overrides = {};
    storeState.listeners.forEach((l) => l());
    return { overrides: {} };
  });

  beforeEach(() => {
    storeState.platform = 'darwin';
    storeState.overrides = {};
    storeState.globalFailures = [];
    storeState.voiceShortcut = null;
    storeState.listeners.clear();
    localStorage.clear();
    setTerminalPreferCtrlShortcuts(true);
    setOverride.mockClear();
    resetAll.mockClear();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onAuthStateChange: vi.fn(() => () => {}),
        appShortcuts: {
          setOverride,
          clearOverride: vi.fn(async (id: AppShortcutId) => {
            delete storeState.overrides[id];
            storeState.listeners.forEach(listener => listener());
            return { overrides: storeState.overrides };
          }),
          resetAll,
          setRecording: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, 'electronAPI');
    localStorage.clear();
  });

  it('renders grouped sections, collapses unset commands until expanded, and filters by search/status', () => {
    render(<KeyboardShortcutsSection />);

    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.navigation/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.task/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.composer/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.workspace/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.document/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.browser/ })).toBeTruthy();

    expect(document.getElementById('settings-shortcut-rename-task')).toBeNull();
    const taskSection = document.getElementById('settings-shortcuts-group-task')!;
    fireEvent.click(taskSection.querySelector('button[aria-expanded="false"]')!);
    expect(document.getElementById('settings-shortcut-rename-task')).toBeTruthy();
    expect(
      document
        .getElementById('settings-shortcut-rename-task')!
        .querySelectorAll('button[data-setting-id]'),
    ).toHaveLength(1);

    expect(document.getElementById('settings-shortcut-switch-session-1')).toBeNull();
    fireEvent.click(screen.getByText('settings.shortcuts.quickSwitchRange.label'));
    expect(document.getElementById('settings-shortcut-switch-session-1')).toBeTruthy();
    expect(document.getElementById('settings-shortcut-switch-session-9')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'settings.shortcuts.filter.unset' }));
    expect(document.getElementById('settings-shortcut-command-palette')).toBeNull();
    expect(document.getElementById('settings-shortcut-rename-task')).toBeTruthy();
  });

  it('shows all quick switch slots for a range search and narrows a slot search', () => {
    render(<KeyboardShortcutsSection />);

    const search = screen.getByLabelText('settings.shortcuts.searchPlaceholder');
    const slots = () => document.querySelectorAll('[id^="settings-shortcut-switch-session-"]');
    fireEvent.change(search, { target: { value: 'quickSwitchRange' } });
    expect(slots()).toHaveLength(0);
    fireEvent.click(screen.getByText('settings.shortcuts.quickSwitchRange.label'));
    expect(slots()).toHaveLength(9);

    fireEvent.change(search, { target: { value: 'switch-session-3' } });
    expect(slots()).toHaveLength(1);
    expect(slots()[0]?.id).toBe('settings-shortcut-switch-session-3');

    fireEvent.change(search, { target: { value: 'quickSwitchRange' } });
    fireEvent.click(screen.getByRole('radio', { name: 'settings.shortcuts.filter.unset' }));
    expect(screen.queryByText('settings.shortcuts.quickSwitchRange.label')).toBeNull();
  });

  it('records two Windows Buddy shortcuts in their dedicated group and keeps both after cancelling a task-slot conflict', async () => {
    storeState.platform = 'win32';
    render(<KeyboardShortcutsSection />);
    expect(screen.getByRole('heading', { name: /settings\.shortcuts\.groups\.companions/ })).toBeTruthy();
    const record = (name: string, code: string) => {
      fireEvent.click(screen.getByRole('button', { name: `settings.shortcuts.editAria:Buddy ${name}` }));
      fireEvent.keyDown(window, { code, key: code.slice(-1), ctrlKey: true, altKey: code !== 'Digit1' });
    };
    record('A', 'KeyJ');
    record('B', 'KeyL');
    record('B', 'Digit1');
    fireEvent.click(await screen.findByRole('button', { name: 'settings.shortcuts.cancel' }));
    expect(storeState.overrides).toEqual({
      'open-companion:A': expect.objectContaining({ code: 'KeyJ' }),
      'open-companion:B': expect.objectContaining({ code: 'KeyL' }),
    });
    expect(getEffectiveAppShortcuts(storeState.overrides, 'win32').get('switch-session-1'))
      .toEqual([expect.objectContaining({ ctrl: true, code: 'Digit1' })]);
  });

  it('clears paused and deleted Buddies separately and keeps other bindings', () => {
    storeState.platform = 'win32';
    const combo = (code: string) => ({ code, ctrl: true, alt: true, meta: false, shift: false });
    storeState.overrides = {
      'open-companion:Paused': combo('KeyJ'), 'open-companion:Deleted': combo('KeyL'),
      'open-companion:A': combo('KeyU'), 'rename-task': combo('KeyY'),
    };
    const voiceConflict = (code: string) => findVoiceInputAppShortcutConflict({
      trigger: 'keyboard', code, key: code.slice(-1),
      modifiers: { meta: false, ctrl: true, alt: true, shift: false, fn: false },
    }, Array.from(getEffectiveAppShortcuts(storeState.overrides, 'win32'), ([id, combos]) => ({ id, combos })));
    render(<KeyboardShortcutsSection />);
    fireEvent.click(screen.getByRole('radio', { name: 'settings.shortcuts.filter.customizedWithCount' }));
    for (const [label, id, code] of [
      ['Buddy Paused', 'Paused', 'KeyJ'], ['settings.imBot.replyTarget.missingCompanion', 'Deleted', 'KeyL'],
    ]) {
      expect(voiceConflict(code)).toBe(`open-companion:${id}`);
      const name = 'settings.shortcuts.deleteAria:' + label;
      fireEvent.click(screen.getByRole('button', { name }));
      expect(screen.queryByRole('button', { name })).toBeNull();
      expect(voiceConflict(code)).toBeNull();
    }
    expect(storeState.overrides).toEqual({ 'open-companion:A': combo('KeyU'), 'rename-task': combo('KeyY') });
  });

  it('offers one-click conflict replacement when recording collides with another rebindable shortcut', async () => {
    render(<KeyboardShortcutsSection />);

    const taskSection = document.getElementById('settings-shortcuts-group-task')!;
    fireEvent.click(taskSection.querySelector('button[aria-expanded="false"]')!);
    const renameRow = document.getElementById('settings-shortcut-rename-task')!;
    const editBtn = renameRow.querySelector('button[data-setting-id]') as HTMLButtonElement;
    fireEvent.click(editBtn);
    await waitFor(() => expect(document.body.dataset.appShortcutRecording).toBe('1'));

    fireEvent.keyDown(window, { code: 'KeyE', key: 'e', metaKey: true });

    const replaceBtn = await screen.findByRole('button', {
      name: 'settings.shortcuts.conflictBar.replace',
    });
    fireEvent.click(replaceBtn);

    await waitFor(() => expect(setOverride).toHaveBeenCalledTimes(2));
    expect(setOverride).toHaveBeenNthCalledWith(1, 'archive-or-complete-task', null);
    expect(setOverride).toHaveBeenNthCalledWith(
      2,
      'rename-task',
      expect.objectContaining({
        code: 'KeyE',
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
      }),
    );
  });

  it.each([false, true])('rejects a voice collision (voice rebound after recording: %s)', (rebindAfterRecording) => {
    const voiceShortcut = {
      trigger: 'keyboard' as const,
      code: 'KeyK',
      key: 'k',
      modifiers: { meta: true, ctrl: false, alt: false, shift: false, fn: false },
    };
    if (!rebindAfterRecording) storeState.voiceShortcut = voiceShortcut;
    render(<KeyboardShortcutsSection />);

    const taskSection = document.getElementById('settings-shortcuts-group-task')!;
    fireEvent.click(taskSection.querySelector('button[aria-expanded="false"]')!);
    const renameRow = document.getElementById('settings-shortcut-rename-task')!;
    fireEvent.click(renameRow.querySelector('button[data-setting-id]')!);
    fireEvent.keyDown(window, { code: 'KeyK', key: 'k', metaKey: true });

    if (rebindAfterRecording) {
      storeState.voiceShortcut = voiceShortcut;
      fireEvent.click(screen.getByRole('button', { name: 'settings.shortcuts.conflictBar.replace' }));
    }
    expect(screen.getByText('settings.shortcuts.errors.voiceConflict')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.shortcuts.conflictBar.replace' })).toBeNull();
    expect(setOverride).not.toHaveBeenCalled();
  });

  it('echoes held modifiers while recording and clears binding on bare Backspace', async () => {
    render(<KeyboardShortcutsSection />);

    const paletteRow = document.getElementById('settings-shortcut-command-palette')!;
    fireEvent.click(
      paletteRow.querySelector('button[aria-label^="settings.shortcuts.editAria"]')!,
    );
    await waitFor(() => expect(document.body.dataset.appShortcutRecording).toBe('1'));

    fireEvent.keyDown(window, { code: 'MetaLeft', key: 'Meta', metaKey: true, shiftKey: true });
    expect(screen.getByText('settings.shortcuts.recordingWaitKey')).toBeTruthy();
    const status = screen.getByRole('status');
    expect(Array.from(status.querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⇧', '⌘']);

    fireEvent.keyDown(window, { code: 'Backspace', key: 'Backspace' });
    await waitFor(() => expect(setOverride).toHaveBeenCalledWith('command-palette', null));
  });

  it('supports macOS modifier alias search and keystroke-to-search capture', async () => {
    render(<KeyboardShortcutsSection />);

    const searchInput = screen.getByLabelText('settings.shortcuts.searchPlaceholder');
    fireEvent.change(searchInput, { target: { value: 'cmd k' } });
    expect(document.getElementById('settings-shortcut-command-palette')).toBeTruthy();
    expect(document.getElementById('settings-shortcut-toggle-sidebar')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'settings.shortcuts.captureSearch.enable' }));
    await waitFor(() => expect(document.body.dataset.appShortcutRecording).toBe('1'));
    fireEvent.keyDown(window, { code: 'KeyB', key: 'b', metaKey: true });

    await waitFor(() => {
      expect((searchInput as HTMLInputElement).value).toBe('⌘B');
      expect(document.getElementById('settings-shortcut-toggle-sidebar')).toBeTruthy();
      expect(document.getElementById('settings-shortcut-command-palette')).toBeNull();
    });
  });

  it('auto-expands a collapsed unset shortcut when navigated via external settings search', () => {
    render(
      <SettingsSearchNavigationContext.Provider
        value={{ entry: appShortcutSettings['rename-task'], activation: 1 }}
      >
        <KeyboardShortcutsSection />
      </SettingsSearchNavigationContext.Provider>,
    );

    expect(document.getElementById('settings-shortcut-rename-task')).toBeTruthy();
  });

  describe('privacy screen shortcut', () => {
    const awayGuardState = { available: true, enabled: false, delaySeconds: null, appearance: 'default', permission: 'granted' };

    function installAwayGuard(state: Partial<typeof awayGuardState>) {
      Object.assign(window.electronAPI, {
        platform: 'darwin',
        osRelease: '24.0.0',
        windowBehavior: { getAwayGuardState: vi.fn(async () => ({ ...awayGuardState, ...state })) },
      });
    }

    function renderAt(entry = appShortcutSettings['away-guard']) {
      return render(
        <SettingsSearchNavigationContext.Provider value={{ entry, activation: 1 }}>
          <MemoryRouter initialEntries={['/settings?tab=shortcuts']}>
            <KeyboardShortcutsSection />
            <LocationProbe />
          </MemoryRouter>
        </SettingsSearchNavigationContext.Provider>,
      );
    }

    it('starts recording when the When You\'re Away row asked for it', async () => {
      installAwayGuard({});
      requestShortcutRecording('away-guard');
      renderAt();
      const row = document.getElementById('settings-shortcut-away-guard');
      expect(row?.querySelector('[role="status"]')).toBeTruthy();
      expect(window.electronAPI.appShortcuts.setRecording).toHaveBeenCalledWith(true);
    });

    it('only highlights the row when navigated without a recording request', () => {
      installAwayGuard({});
      renderAt();
      expect(document.getElementById('settings-shortcut-away-guard')?.querySelector('[role="status"]')).toBeNull();
    });

    it('replaces the second line with an inline switch link while off', async () => {
      installAwayGuard({});
      renderAt(appShortcutSettings['toggle-sidebar']);
      const statusText = await screen.findByText('settings.windowBehavior.awayGuard.shortcut.inactive');
      expect(statusText.getAttribute('title')).toBe('settings.windowBehavior.awayGuard.shortcut.inactive');
      expect(screen.queryByText('settings.shortcuts.items.away-guard.description')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'settings.awayFromComputer.title' }));
      expect(screen.getByTestId('location').textContent).toBe('/settings?section=settings.windowBehavior.awayGuard.label');
    });

    it('shows only the standard description on the second line while enabled with permission granted', async () => {
      installAwayGuard({ enabled: true });
      renderAt(appShortcutSettings['toggle-sidebar']);
      await waitFor(() => {
        expect(window.electronAPI.windowBehavior.getAwayGuardState).toHaveBeenCalled();
      });
      expect(screen.getByText('settings.shortcuts.items.away-guard.description')).toBeTruthy();
      expect(document.querySelectorAll('[data-away-guard-note]')).toHaveLength(0);
      expect(screen.queryByText('settings.windowBehavior.awayGuard.shortcut.hint')).toBeNull();
    });

    it('falls back to the standard description when the shortcut row already shows a global occupation error', async () => {
      storeState.globalFailures = ['away-guard'];
      installAwayGuard({ enabled: true, permission: 'missing' });
      renderAt(appShortcutSettings['toggle-sidebar']);
      expect(await screen.findByText('settings.shortcuts.errors.globalOccupied')).toBeTruthy();
      expect(screen.getByText('settings.shortcuts.items.away-guard.description')).toBeTruthy();
      expect(document.querySelectorAll('[data-away-guard-note]')).toHaveLength(0);
    });

    it('replaces the second line with an inline permission link while on without permission', async () => {
      installAwayGuard({ enabled: true, permission: 'missing' });
      renderAt(appShortcutSettings['toggle-sidebar']);
      const statusText = await screen.findByText('settings.windowBehavior.awayGuard.shortcut.permissionMissing');
      expect(statusText.getAttribute('title')).toBe('settings.windowBehavior.awayGuard.shortcut.permissionMissing');
      expect(screen.queryByText('settings.shortcuts.items.away-guard.description')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'settings.windowBehavior.awayGuard.shortcut.grant' }));
      expect(screen.getByTestId('location').textContent).toBe('/settings?section=settings.windowBehavior.awayGuard.label');
    });
  });

  it('guards resetAll behind ConfirmDialog and dispatches cheatsheet from page header', async () => {
    const dispatched: string[] = [];
    const unsubscribe = subscribeDesktopShortcutCommand((cmd) => {
      dispatched.push(cmd.type);
    });
    try {
      storeState.overrides = {
        'new-maker': { code: 'KeyN', meta: true, ctrl: false, alt: false, shift: true },
      };
      render(<KeyboardShortcutsSection />);

      fireEvent.click(screen.getByRole('button', { name: /settings\.shortcuts\.cheatsheetButton/ }));
      expect(dispatched).toEqual(['open-shortcut-cheatsheet']);

      fireEvent.click(screen.getByRole('button', { name: 'settings.shortcuts.resetAll' }));
      expect(resetAll).not.toHaveBeenCalled();
      expect(screen.getByText('settings.shortcuts.resetAllConfirm.heading')).toBeTruthy();

      const confirmButtons = screen.getAllByRole('button', { name: 'settings.shortcuts.resetAll' });
      fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
      await waitFor(() => expect(resetAll).toHaveBeenCalledTimes(1));
    } finally {
      unsubscribe();
    }
  });

  it('toggles terminal Ctrl priority switch, shows related shortcut previews, and opens their settings', () => {
    storeState.voiceShortcut = {
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
    };
    const openSetting = vi.fn();
    render(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0, openSetting }}>
        <KeyboardShortcutsSection />
      </SettingsSearchNavigationContext.Provider>,
    );

    const terminalSwitch = screen.getByRole('switch', {
      name: 'settings.shortcuts.compatibility.terminalPreferCtrl.label',
    });
    expect(getTerminalPreferCtrlShortcuts()).toBe(true);
    fireEvent.click(terminalSwitch);
    expect(getTerminalPreferCtrlShortcuts()).toBe(false);

    const sendRow = document.getElementById('settings-shortcut-related-message-send')!;
    expect(Array.from(sendRow.querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['Enter']);
    const voiceRow = document.getElementById('settings-shortcut-related-voice-input')!;
    expect(voiceRow.querySelectorAll('kbd').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByText('settings.shortcuts.compatibility.voiceInput.label'));
    expect(openSetting).toHaveBeenCalledWith(expect.objectContaining({ id: 'settings.voiceInput.shortcut.label' }));
    fireEvent.click(screen.getByText('settings.shortcuts.compatibility.messageSend.label'));
    expect(openSetting).toHaveBeenCalledWith(expect.objectContaining({ id: 'settings.composer.sendShortcut.label' }));
  });

  it('enforces mutually exclusive capture modes across search capture, recording, and conflict re-record', async () => {
    render(<KeyboardShortcutsSection />);
    const captureBtn = screen.getByRole('button', {
      name: 'settings.shortcuts.captureSearch.enable',
    });

    fireEvent.click(captureBtn);
    await waitFor(() => {
      expect(captureBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.body.dataset.appShortcutRecording).toBe('1');
    });

    const paletteRow = document.getElementById('settings-shortcut-command-palette')!;
    fireEvent.click(paletteRow.querySelector('button[aria-label^="settings.shortcuts.editAria"]')!);
    await waitFor(() => {
      expect(captureBtn.getAttribute('aria-pressed')).toBe('false');
      expect(document.body.dataset.appShortcutRecording).toBe('1');
    });

    fireEvent.keyDown(window, { code: 'KeyE', key: 'e', metaKey: true });
    const rerecordBtn = await screen.findByRole('button', {
      name: 'settings.shortcuts.conflictBar.rerecord',
    });
    fireEvent.click(captureBtn);
    await waitFor(() => expect(captureBtn.getAttribute('aria-pressed')).toBe('true'));

    fireEvent.click(rerecordBtn);
    await waitFor(() => {
      expect(captureBtn.getAttribute('aria-pressed')).toBe('false');
      expect(document.body.dataset.appShortcutRecording).toBe('1');
    });

    fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' });
    await waitFor(() => expect(document.body.dataset.appShortcutRecording).toBeUndefined());
  });

  it('clears a Windows Buddy binding via clearOverride when pressing bare Backspace in recording mode', async () => {
    storeState.platform = 'win32';
    storeState.overrides = {
      'open-companion:A': { code: 'KeyU', ctrl: true, alt: true, meta: false, shift: false },
    };
    render(<KeyboardShortcutsSection />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.shortcuts.editAria:Buddy A' }));
    await waitFor(() => expect(document.body.dataset.appShortcutRecording).toBe('1'));

    fireEvent.keyDown(window, { code: 'Backspace', key: 'Backspace' });
    await waitFor(() => expect(storeState.overrides).toEqual({}));
    expect(setOverride).not.toHaveBeenCalled();
  });

  it('preserves punctuation main keys in voice preview and avoids modifier-alias substring leaks in search', () => {
    storeState.voiceShortcut = {
      trigger: 'keyboard',
      code: 'Slash',
      key: '/',
      modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false },
    };
    render(<KeyboardShortcutsSection />);

    const voiceRow = document.getElementById('settings-shortcut-related-voice-input')!;
    const voiceCaps = Array.from(voiceRow.querySelectorAll('kbd')).map((el) => el.textContent);
    expect(voiceCaps[voiceCaps.length - 1]).toBe('/');

    const prevTabRow = document.getElementById('settings-shortcut-right-tab-prev')!;
    expect(prevTabRow).not.toBeNull();
    expect(prevTabRow.innerHTML).not.toContain('opacity-70');
    expect(prevTabRow.querySelectorAll('kbd').length).toBeGreaterThanOrEqual(5);

    const searchInput = screen.getByPlaceholderText('settings.shortcuts.searchPlaceholder');
    fireEvent.change(searchInput, { target: { value: 'cmd m' } });
    expect(document.getElementById('settings-shortcut-command-palette')).toBeNull();
    expect(document.getElementById('settings-shortcut-toggle-sidebar')).toBeNull();
  });
});
