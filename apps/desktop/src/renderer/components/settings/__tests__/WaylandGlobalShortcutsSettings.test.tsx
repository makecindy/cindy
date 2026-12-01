// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  platform: 'linux' as string,
  linuxX11: false,
  supportsGlobalVoiceShortcut: false,
  waylandStatus: {
    isWayland: true,
    portalAvailable: false,
    triggers: {},
  } as WaylandGlobalShortcutsStatus,
  configureWaylandGlobalShortcuts: vi.fn(async () => ({
    ok: true,
    status: {
      isWayland: true,
      portalAvailable: true,
      triggers: {
        'voice-input': 'Alt+Space',
      },
    },
  })),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/i18n', () => ({ SUPPORTED_LOCALES: ['en'] }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'remote' }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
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
  getAppShortcutCombos: () => [],
  getAppShortcutGlobalFailures: () => [],
  getAppShortcutOverrides: () => ({}),
  getAppShortcutLinuxX11: () => mocks.linuxX11,
  getAppShortcutPlatform: () => mocks.platform,
  getWaylandGlobalShortcutsStatus: () => mocks.waylandStatus,
  subscribeAppShortcuts: () => () => {},
}));

import { KeyboardShortcutsSection } from '../KeyboardShortcutsSection';
import { VoiceInputSection } from '../VoiceInputSection';
import { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';

function VoiceInputWrapper() {
  return <VoiceInputSection modelSelection={useVoiceInputModelSelection()} />;
}

/**
 * 依据：大项 B v2（叠在 #14032 + #13932 之上）— Linux 三态统一模型：
 * 1) X11：沿用 #14032 / #13932 的交互式快捷键配置；
 * 2) Wayland 有 GlobalShortcuts portal：展示当前触发键与可用系统配置按钮，绝不显示「Wayland 暂不支持」；
 * 3) Wayland 无 portal（如 Ubuntu 24.04 GNOME 46）：如实说明不可用且零死按钮。
 * 覆盖缺口：已有 KeyboardShortcutsSection / VoiceInputSection 测试未覆盖 Linux 三态联动。
 * 最小失败输入：platform='linux' 下分别传入 X11、Wayland+portal、Wayland 无 portal 状态。
 * tier: unit/jsdom。
 */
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
    expect(screen.getByText('Alt+Space')).toBeTruthy();
    const configureBtn = screen.getByRole('button', { name: 'settings.shortcuts.waylandPortalConfigure' });
    await act(async () => {
      fireEvent.click(configureBtn);
    });
    expect(mocks.configureWaylandGlobalShortcuts).toHaveBeenCalledOnce();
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
    expect(screen.queryByRole('button', { name: 'settings.voiceInput.shortcut.ariaLabel' })).toBeNull();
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
