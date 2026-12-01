// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  overrides: {} as AppShortcutOverrides,
  voiceShortcut: null as import('@/voice-input/shortcut').VoiceInputShortcut | null,
  listeners: new Set<() => void>(),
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
    getEffectiveAppShortcuts(storeState.overrides, 'darwin').get(id) ?? [],
  getAppShortcutGlobalFailures: () => [],
  getAppShortcutOverrides: () => storeState.overrides,
  getAppShortcutPlatform: () => 'darwin',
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

  beforeEach(() => {
    storeState.overrides = {};
    storeState.voiceShortcut = null;
    storeState.listeners.clear();
    localStorage.clear();
    setTerminalPreferCtrlShortcuts(true);
    setOverride.mockClear();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onAuthStateChange: vi.fn(() => () => {}),
        appShortcuts: {
          setOverride,
          clearOverride: vi.fn(async () => ({ overrides: {} })),
          resetAll: vi.fn(async () => ({ overrides: {} })),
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

  it('renders grouped sections, expandable 1-9 quick switch grid, and filters by search/status', () => {
    render(<KeyboardShortcutsSection />);

    expect(screen.getByText('settings.shortcuts.groups.navigation')).toBeTruthy();
    expect(screen.getByText('settings.shortcuts.groups.task')).toBeTruthy();
    expect(screen.getByText('settings.shortcuts.groups.composer')).toBeTruthy();
    expect(screen.getByText('settings.shortcuts.groups.workspace')).toBeTruthy();
    expect(screen.getByText('settings.shortcuts.groups.document')).toBeTruthy();
    expect(screen.getByText('settings.shortcuts.groups.browser')).toBeTruthy();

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

  it('offers one-click conflict replacement when recording collides with another rebindable shortcut', async () => {
    render(<KeyboardShortcutsSection />);

    // Click rename-task keycap to start recording, then press ⌘E (bound to archive-or-complete-task).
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

  it('toggles terminal Ctrl priority switch and invokes tab jump callback for related settings', () => {
    const onSelectTab = vi.fn();
    render(<KeyboardShortcutsSection onSelectTab={onSelectTab} />);

    const terminalSwitch = screen.getByRole('switch', {
      name: 'settings.shortcuts.compatibility.terminalPreferCtrl.label',
    });
    expect(getTerminalPreferCtrlShortcuts()).toBe(true);
    fireEvent.click(terminalSwitch);
    expect(getTerminalPreferCtrlShortcuts()).toBe(false);

    fireEvent.click(screen.getByText('settings.shortcuts.compatibility.voiceInput.label'));
    expect(onSelectTab).toHaveBeenCalledWith('voice-input');
    fireEvent.click(screen.getByText('settings.shortcuts.compatibility.messageSend.label'));
    expect(onSelectTab).toHaveBeenCalledWith('general');
  });
});
