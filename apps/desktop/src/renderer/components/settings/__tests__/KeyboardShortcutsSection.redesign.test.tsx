// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { findVoiceInputAppShortcutConflict } from '@/voice-input/appShortcutConflict';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getEffectiveAppShortcuts,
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
  getAppShortcutGlobalFailures: () => [],
  getAppShortcutOverrides: () => storeState.overrides,
  getAppShortcutPlatform: () => storeState.platform,
  getAppShortcutLinuxX11: () => false,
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

    // Unset advanced commands start collapsed under each group's disclosure toggle.
    expect(document.getElementById('settings-shortcut-rename-task')).toBeNull();
    const taskSection = document.getElementById('settings-shortcuts-group-task')!;
    fireEvent.click(taskSection.querySelector('button[aria-expanded="false"]')!);
    expect(document.getElementById('settings-shortcut-rename-task')).toBeTruthy();
    // Quiet-by-default: an unset row renders only its edit trigger, not a disabled trash button.
    expect(
      document
        .getElementById('settings-shortcut-rename-task')!
        .querySelectorAll('button[data-setting-id]'),
    ).toHaveLength(1);

    // Quick switch 1-9 starts collapsed and expands on click.
    expect(document.getElementById('settings-shortcut-switch-session-1')).toBeNull();
    fireEvent.click(screen.getByText('settings.shortcuts.quickSwitchRange.label'));
    expect(document.getElementById('settings-shortcut-switch-session-1')).toBeTruthy();
    expect(document.getElementById('settings-shortcut-switch-session-9')).toBeTruthy();

    // Filtering by unset hides bound shortcuts like command-palette and keeps unset ones like rename-task.
    fireEvent.click(screen.getByRole('radio', { name: 'settings.shortcuts.filter.unset' }));
    expect(document.getElementById('settings-shortcut-command-palette')).toBeNull();
    expect(document.getElementById('settings-shortcut-rename-task')).toBeTruthy();
  });

  // #16501: a search matching the range label alone used to expand an empty grid.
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

  // #15768, unit. Real recording rows must preserve two independent Buddy bindings
  // when the user cancels a collision with an existing visible-task shortcut.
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

  // #15778, unit. Unavailable targets must still release their saved keys from
  // the customized list, including keys reserved by the voice recorder.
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

    // Expand unset task commands, click rename-task to record, then press ⌘E (bound to archive-or-complete-task).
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

  // A yielding default must never offer to replace an active voice binding, even if
  // voice was rebound after the replacement prompt appeared.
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

    // Holding Shift+Meta renders live modifier keycap preview.
    fireEvent.keyDown(window, { code: 'MetaLeft', key: 'Meta', metaKey: true, shiftKey: true });
    expect(screen.getByText('settings.shortcuts.recordingWaitKey')).toBeTruthy();
    const status = screen.getByRole('status');
    expect(Array.from(status.querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['⇧', '⌘']);

    // Pressing bare Backspace clears the active binding directly.
    fireEvent.keyDown(window, { code: 'Backspace', key: 'Backspace' });
    await waitFor(() => expect(setOverride).toHaveBeenCalledWith('command-palette', null));
  });

  it('supports macOS modifier alias search and keystroke-to-search capture', async () => {
    render(<KeyboardShortcutsSection />);

    const searchInput = screen.getByLabelText('settings.shortcuts.searchPlaceholder');
    fireEvent.change(searchInput, { target: { value: 'cmd k' } });
    expect(document.getElementById('settings-shortcut-command-palette')).toBeTruthy();
    expect(document.getElementById('settings-shortcut-toggle-sidebar')).toBeNull();

    // Keystroke capture fills the search bar directly and filters to matching shortcuts.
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

      // Clicking Reset all opens ConfirmDialog without calling resetAll immediately.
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

  it('toggles terminal Ctrl priority switch, shows related shortcut previews, and invokes tab jumps', () => {
    storeState.voiceShortcut = {
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
    };
    const onSelectTab = vi.fn();
    render(<KeyboardShortcutsSection onSelectTab={onSelectTab} />);

    const terminalSwitch = screen.getByRole('switch', {
      name: 'settings.shortcuts.compatibility.terminalPreferCtrl.label',
    });
    expect(getTerminalPreferCtrlShortcuts()).toBe(true);
    fireEvent.click(terminalSwitch);
    expect(getTerminalPreferCtrlShortcuts()).toBe(false);

    // Related rows preview current voice & message send shortcuts as discrete keycaps.
    const sendRow = document.getElementById('settings-shortcut-related-message-send')!;
    expect(Array.from(sendRow.querySelectorAll('kbd')).map((el) => el.textContent)).toEqual(['Enter']);
    const voiceRow = document.getElementById('settings-shortcut-related-voice-input')!;
    expect(voiceRow.querySelectorAll('kbd').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByText('settings.shortcuts.compatibility.voiceInput.label'));
    expect(onSelectTab).toHaveBeenCalledWith('voice-input');
    fireEvent.click(screen.getByText('settings.shortcuts.compatibility.messageSend.label'));
    expect(onSelectTab).toHaveBeenCalledWith('general');
  });

  it('enforces mutually exclusive capture modes across search capture, recording, and conflict re-record', async () => {
    render(<KeyboardShortcutsSection />);
    const captureBtn = screen.getByRole('button', {
      name: 'settings.shortcuts.captureSearch.enable',
    });

    // Enter keystroke-to-search capture mode.
    fireEvent.click(captureBtn);
    await waitFor(() => {
      expect(captureBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.body.dataset.appShortcutRecording).toBe('1');
    });

    // Starting row recording while capture-search is active must turn capture-search off immediately.
    const paletteRow = document.getElementById('settings-shortcut-command-palette')!;
    fireEvent.click(paletteRow.querySelector('button[aria-label^="settings.shortcuts.editAria"]')!);
    await waitFor(() => {
      expect(captureBtn.getAttribute('aria-pressed')).toBe('false');
      expect(document.body.dataset.appShortcutRecording).toBe('1');
    });

    // Trigger conflict, re-enable capture-search, then click conflict "rerecord": capture-search must yield.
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

    // Escape exits cleanly and releases the global recording lock.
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

    // Voice shortcut preview must preserve "/" as a discrete keycap rather than splitting it away.
    const voiceRow = document.getElementById('settings-shortcut-related-voice-input')!;
    const voiceCaps = Array.from(voiceRow.querySelectorAll('kbd')).map((el) => el.textContent);
    expect(voiceCaps[voiceCaps.length - 1]).toBe('/');

    // Secondary shortcut combos must use opaque semantic tone classes rather than opacity-70.
    const prevTabRow = document.getElementById('settings-shortcut-right-tab-prev')!;
    expect(prevTabRow).not.toBeNull();
    expect(prevTabRow.innerHTML).not.toContain('opacity-70');
    expect(prevTabRow.querySelectorAll('kbd').length).toBeGreaterThanOrEqual(5);

    // Searching "cmd m" must not falsely match ⌘K (command-palette) via "command"/"meta" alias letters.
    const searchInput = screen.getByPlaceholderText('settings.shortcuts.searchPlaceholder');
    fireEvent.change(searchInput, { target: { value: 'cmd m' } });
    expect(document.getElementById('settings-shortcut-command-palette')).toBeNull();
    expect(document.getElementById('settings-shortcut-toggle-sidebar')).toBeNull();
  });
});
