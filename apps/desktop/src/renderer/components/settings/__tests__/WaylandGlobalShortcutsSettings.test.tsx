// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getEffectiveAppShortcuts, type AppShortcutId } from '../../../../shared/appShortcuts';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  type WaylandGlobalShortcutsStatus,
} from '../../../../shared/waylandGlobalShortcuts';
import { getDefaultVoiceInputSettings } from '../../../../shared/voiceInputData';
import {
  WORKLOUDER_CODEX_EMPTY_DEVICE_STATE,
  createWorkLouderCodexDefaultSettings,
} from '../../../../shared/workLouderCodex';
import {
  emptyGamepadDevice,
  createXboxGamepadDefaultSettings,
  type GamepadFamily,
} from '../../../../shared/xboxGamepad';

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  platform: 'linux' as string,
  linuxX11: false,
  supportsGlobalVoiceShortcut: false,
  waylandStatus: {
    isWayland: true,
    portalAvailable: false,
    triggers: {},
  } as WaylandGlobalShortcutsStatus,
  configureWaylandGlobalShortcuts: vi.fn(
    async (): Promise<{
      ok: boolean;
      cancelled?: boolean;
      status: WaylandGlobalShortcutsStatus;
    }> => ({
      ok: true,
      status: {
        isWayland: true,
        portalAvailable: true,
        triggers: {
          'voice-input': 'Alt+Space',
        },
      },
    }),
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => {
      if (!params) return key;
      const { defaultValue: _defaultValue, ...rest } = params;
      return Object.keys(rest).length > 0 ? `${key}:${JSON.stringify(rest)}` : key;
    },
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/i18n', () => ({ SUPPORTED_LOCALES: ['en'] }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'remote' }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: mocks.toastError, info: vi.fn() } }));
vi.mock('../VoiceConversationGlobalSettingsCard', () => ({ VoiceConversationGlobalSettingsCard: () => null }));
vi.mock('../VoiceSpeakerFilterCard', () => ({ VoiceSpeakerFilterCard: () => null }));
vi.mock('../VoiceOfflineAsrCard', () => ({ VoiceOfflineAsrCard: () => null }));
vi.mock('@/hooks/useVoiceInputModelSelection', () => ({
  useVoiceInputModelSelection: () => ({ ready: false, selection: null, asrProfiles: [] }),
}));
vi.mock('@/features/skillhub/hooks/useSkillhub', () => ({
  useSkillhub: () => ({ skills: [], bootstrapped: true, refresh: vi.fn() }),
}));
vi.mock('@/hooks/useWorkLouderCodex', () => ({
  useWorkLouderCodex: () => ({
    state: {
      connectionStatus: 'not-detected',
      connectionReason: null,
      devicePresent: false,
      device: { ...WORKLOUDER_CODEX_EMPTY_DEVICE_STATE },
      settings: createWorkLouderCodexDefaultSettings('codex-micro'),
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
}));
vi.mock('@/hooks/useXboxGamepad', () => ({
  useXboxGamepad: ({ family = 'xbox' }: { family?: GamepadFamily } = {}) => ({
    state: {
      connectionStatus: 'not-detected',
      devicePresent: false,
      deviceName: null,
      device: emptyGamepadDevice(family),
      settings: createXboxGamepadDefaultSettings(),
    },
    loading: false,
    saving: false,
    error: null,
    setSettings: vi.fn(),
    resetSettings: vi.fn(),
    reload: vi.fn(),
  }),
}));
vi.mock('@/lib/appShortcutStore', () => ({
  getAppShortcutCombos: (id: AppShortcutId) =>
    getEffectiveAppShortcuts({}, mocks.platform, [], mocks.linuxX11).get(id) ?? [],
  getAppShortcutGlobalFailures: () => [],
  getAppShortcutOverrides: () => ({}),
  getAppShortcutLinuxX11: () => mocks.linuxX11,
  getAppShortcutPlatform: () => mocks.platform,
  getVoiceShortcutCombos: () => [],
  getWaylandGlobalShortcutsStatus: () => mocks.waylandStatus,
  subscribeAppShortcuts: () => () => {},
}));

import { KeyboardShortcutsSection } from '../KeyboardShortcutsSection';
import { VoiceInputSection } from '../VoiceInputSection';
import { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';

function VoiceInputWrapper() {
  return <VoiceInputSection modelSelection={useVoiceInputModelSelection()} />;
}

describe('Linux three-state global shortcuts settings UI', () => {
  function installElectronApi(): void {
    const settings = getDefaultVoiceInputSettings('linux', undefined, {
      linuxX11Supported: mocks.supportsGlobalVoiceShortcut,
    });
    const permissions = {
      microphone: { ok: true, status: 'granted' },
      inputMonitoring: { ok: true, status: 'not-required' },
      accessibility: { ok: true, status: 'not-required' },
    };
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'linux',
        appShortcuts: {
          configureWaylandGlobalShortcuts: mocks.configureWaylandGlobalShortcuts,
          setRecording: vi.fn(),
          setOverride: vi.fn(),
          clearOverride: vi.fn(),
          resetAll: vi.fn(),
        },
        voiceInput: {
          supportsGlobalShortcut: mocks.supportsGlobalVoiceShortcut,
          getDataSnapshot: () => ({ settings }),
          updateSettings: vi.fn(async () => settings),
          setGlobalShortcut: vi.fn(async () => ({ ok: true })),
          onDataChanged: () => () => {},
          getHistory: () => [],
          getSystemPermissionsCached: () => permissions,
          getSystemPermissions: async () => permissions,
        },
      },
    });
  }

  beforeEach(() => {
    mocks.platform = 'linux';
    mocks.linuxX11 = false;
    mocks.supportsGlobalVoiceShortcut = false;
    mocks.waylandStatus = { ...EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS, triggers: {} };
    mocks.configureWaylandGlobalShortcuts.mockClear();
    installElectronApi();
  });

  afterEach(cleanup);

  it.each([true, false])(
    'marks region-screenshot honestly as unavailable with no trigger or Configure button on Wayland (portalAvailable=%s)',
    (portalAvailable) => {
      mocks.waylandStatus = {
        isWayland: true,
        portalAvailable,
        triggers: { 'voice-input': 'Alt+Space' },
      };

      render(<MemoryRouter><KeyboardShortcutsSection /></MemoryRouter>);

      expect(screen.getByText('settings.shortcuts.items.region-screenshot.label')).toBeTruthy();
      expect(screen.getByText('settings.shortcuts.waylandScreenshotUnavailable')).toBeTruthy();
      expect(screen.getByText('settings.shortcuts.waylandUnsupportedBadge')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' })).toBeNull();
    },
  );

  it('keeps #13932 editable region-screenshot row without Wayland unsupported copy on Linux X11', () => {
    mocks.linuxX11 = true;
    mocks.waylandStatus = { isWayland: false, portalAvailable: false, triggers: {} };

    render(<MemoryRouter><KeyboardShortcutsSection /></MemoryRouter>);

    expect(screen.getByText('settings.shortcuts.items.region-screenshot.label')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' })).toBeNull();
    expect(screen.queryByText('settings.shortcuts.waylandScreenshotUnavailable')).toBeNull();
    expect(screen.queryByText('settings.shortcuts.waylandUnsupportedBadge')).toBeNull();
  });

  it('shows portal trigger and Configure button without linuxUnsupported in VoiceInputSection when Wayland portal is available', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: { 'voice-input': 'Alt+Space' },
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByText('settings.voiceInput.shortcut.waylandPortalAvailable')).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.shortcut.linuxUnsupported')).toBeNull();
    expect(screen.getByText('Alt + Space')).toBeTruthy();
    const configureBtn = screen.getByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' });
    await act(async () => {
      fireEvent.click(configureBtn);
    });
    expect(mocks.configureWaylandGlobalShortcuts).toHaveBeenCalledOnce();
  });

  it('keeps the Configure system shortcuts button clickable while a GNOME bind request is pending', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: {},
      boundShortcuts: {},
    };
    const deferred: {
      resolve?: (value: {
        ok: boolean;
        cancelled?: boolean;
        status: WaylandGlobalShortcutsStatus;
      }) => void;
    } = {};
    mocks.configureWaylandGlobalShortcuts
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deferred.resolve = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: {
          isWayland: true,
          portalAvailable: true,
          triggers: { 'voice-input': 'Press <Control><Alt>space' },
        },
      });

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    const configureBtn = screen.getByRole('button', {
      name: 'settings.shortcuts.waylandPortalConfigure',
    }) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(configureBtn);
    });
    expect(configureBtn.disabled).toBe(false);
    expect(mocks.configureWaylandGlobalShortcuts).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(configureBtn);
    });
    expect(mocks.configureWaylandGlobalShortcuts).toHaveBeenCalledTimes(2);
    deferred.resolve?.({ ok: false, cancelled: true, status: mocks.waylandStatus });
  });

  it('does not show save-failed toast when portal configuration is cancelled, and shows error toast on real failure', async () => {
    mocks.toastError.mockClear();
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: {},
      boundShortcuts: {},
    };
    mocks.configureWaylandGlobalShortcuts
      .mockResolvedValueOnce({
        ok: false,
        cancelled: true,
        status: mocks.waylandStatus,
      })
      .mockResolvedValueOnce({
        ok: false,
        status: mocks.waylandStatus,
      });

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    const configureBtn = screen.getByRole('button', {
      name: 'settings.shortcuts.waylandPortalConfigure',
    });
    await act(async () => {
      fireEvent.click(configureBtn);
    });
    expect(mocks.toastError).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(configureBtn);
    });
    expect(mocks.toastError).toHaveBeenCalledWith('settings.shortcuts.errors.saveFailed');
  });

  it('formats GNOME GTK trigger descriptions into consistent key labels and keeps unrecognized text verbatim', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: { 'voice-input': 'Press <Control><Alt>space' },
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByText('Ctrl + Alt + Space')).toBeTruthy();
    expect(screen.queryByText('Press <Control><Alt>space')).toBeNull();

    cleanup();
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: { 'voice-input': 'Custom Gesture' },
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByText('Custom Gesture')).toBeTruthy();
  });

  it('shows honest unavailable copy and zero dead buttons in VoiceInputSection when Wayland portal is unavailable', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: false,
      triggers: {},
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByText('settings.voiceInput.shortcut.waylandPortalUnavailable')).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.shortcut.linuxUnsupported')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' })).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.voiceInput.shortcut.ariaLabel' })).toBeTruthy();
  });

  it('shows app-id-required guidance instead of portal-unavailable when desktop cannot identify Cindy', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: false,
      triggers: {},
      boundShortcuts: {},
      unavailableReason: 'app-id-required',
      isHyprland: false,
      appId: 'cindy',
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByText('settings.voiceInput.shortcut.waylandPortalAppIdRequired')).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.shortcut.waylandPortalUnavailable')).toBeNull();
    expect(screen.queryByText('settings.voiceInput.shortcut.linuxUnsupported')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' })).toBeNull();
  });

  it('shows PyGObject dependency guidance instead of portal-unavailable when helper-dependency-missing is reported', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: false,
      triggers: {},
      boundShortcuts: {},
      unavailableReason: 'helper-dependency-missing',
      isHyprland: false,
      appId: 'cindy',
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(
      screen.getByText('settings.voiceInput.shortcut.waylandPortalHelperDependencyMissing'),
    ).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.shortcut.waylandPortalUnavailable')).toBeNull();
    expect(screen.queryByText('settings.voiceInput.shortcut.waylandPortalAppIdRequired')).toBeNull();
    expect(screen.queryByText('settings.voiceInput.shortcut.linuxUnsupported')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' })).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.voiceInput.shortcut.ariaLabel' })).toBeTruthy();
  });

  it('distinguishes bound-without-trigger on Hyprland from unbound and shows config guidance with actual appId', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: {},
      boundShortcuts: { 'voice-input': true },
      isHyprland: true,
      appId: 'com.xd.cindy.user.h0123456789abcdef',
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByText('settings.voiceInput.shortcut.waylandPortalHyprlandAvailable')).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.shortcut.waylandPortalAvailable')).toBeNull();
    expect(screen.getByText('settings.voiceInput.shortcut.waylandPortalBound')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'settings.shortcuts.waylandPortalConfigure' })).queryByText('settings.voiceInput.shortcut.none')).toBeNull();
    const expectedShortcutId = 'com.xd.cindy.user.h0123456789abcdef:voice-input';
    expect(
      screen.getByText(
        `settings.voiceInput.shortcut.waylandPortalHyprlandHint:${JSON.stringify({
          shortcutId: expectedShortcutId,
          legacyBind: `bind = CTRL ALT, SPACE, global, ${expectedShortcutId}`,
          luaBind: `hl.bind("CTRL + ALT + SPACE", hl.dsp.global("${expectedShortcutId}"))`,
        })}`,
      ),
    ).toBeTruthy();
  });

  it('shows Not set and omits Hyprland bind hint when shortcut is genuinely unbound', async () => {
    mocks.waylandStatus = {
      isWayland: true,
      portalAvailable: true,
      triggers: {},
      boundShortcuts: {},
      isHyprland: true,
      appId: 'cindy',
    };

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(within(screen.getByRole('group', { name: 'settings.shortcuts.waylandPortalConfigure' })).getByText('settings.voiceInput.shortcut.none')).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.shortcut.waylandPortalBound')).toBeNull();
    expect(screen.queryByText(/waylandPortalHyprlandHint/)).toBeNull();
  });

  it('keeps #14032 interactive shortcut recorder on Linux X11', async () => {
    mocks.linuxX11 = true;
    mocks.supportsGlobalVoiceShortcut = true;
    mocks.waylandStatus = { isWayland: false, portalAvailable: false, triggers: {} };
    installElectronApi();

    await act(async () => {
      render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
    });

    expect(screen.getByRole('button', { name: 'settings.voiceInput.shortcut.ariaLabel' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' })).toBeNull();
    expect(screen.queryByText('settings.voiceInput.shortcut.waylandPortalUnavailable')).toBeNull();
  });
});
