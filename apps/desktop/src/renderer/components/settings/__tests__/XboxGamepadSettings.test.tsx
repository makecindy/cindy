// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cloneXboxGamepadLayout,
  createXboxGamepadDefaultSettings,
  type GamepadFamily,
  type XboxGamepadSettings as XboxGamepadSettingsModel,
  type XboxGamepadState,
} from '../../../../shared/xboxGamepad';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const mocks = vi.hoisted(() => ({
  state: null as XboxGamepadState | null,
  loading: true,
  saving: false,
  error: null as 'load' | 'save' | null,
  setSettings: vi.fn(),
  resetSettings: vi.fn(),
  reload: vi.fn(),
  setLayoutPreviewActive: vi.fn(),
  previewListeners: [] as Array<(input: unknown) => void>,
  profiles: [] as Array<{
    id: string;
    name: string;
    enabled: boolean;
    status?: 'active' | 'paused' | 'error' | 'archived' | 'deleting';
    pinnedAt?: number | null;
    hiddenAt?: number | null;
    lastMessageAt?: number | null;
    createdAt?: number;
    sessions?: Array<{ id: string; kind: string; updatedAt: number }>;
  }>,
  profileLoadState: 'ready' as 'pending' | 'ready' | 'error',
  ensureBotProfilesLoaded: vi.fn().mockResolvedValue([]),
  remoteBots: [] as Array<{
    id: string;
    deviceId: string;
    deviceName: string;
    name: string;
    avatar: string;
    avatarColor: string;
    description: string;
    preview: string;
    activityAt: number;
    sessionId: string | null;
    online: boolean;
    connectionKnown?: boolean;
  }>,
  devices: [] as Array<{ deviceId: string; name: string }>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params && 'name' in params) return `${key}:${String(params.name)}`;
      if (params && 'device' in params) return `${key}:${String(params.device)}`;
      return key;
    },
  }),
}));

vi.mock('@/hooks/useXboxGamepad', () => ({
  useXboxGamepad: () => ({
    state: mocks.state,
    loading: mocks.loading,
    saving: mocks.saving,
    error: mocks.error,
    setSettings: mocks.setSettings,
    resetSettings: mocks.resetSettings,
    reload: mocks.reload,
  }),
}));

vi.mock('@/features/skillhub/hooks/useSkillhub', () => ({
  useSkillhub: () => ({
    skills: [],
    bootstrapped: true,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () =>
    mocks.profiles.map((profile, index) => ({
      createdAt: profile.createdAt ?? index + 1,
      sessions: profile.sessions ?? [],
      ...profile,
    })),
  useBotProfilesLoadState: () => mocks.profileLoadState,
  ensureBotProfilesLoaded: (...args: unknown[]) => mocks.ensureBotProfilesLoaded(...args),
}));

vi.mock('@/features/bots/useRemoteBots', () => ({
  useRemoteBotsMirror: () => mocks.remoteBots,
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));

import { XboxGamepadSettings } from '../XboxGamepadSettings';

function loadedState(
  settings: XboxGamepadSettingsModel = createXboxGamepadDefaultSettings(),
  family: GamepadFamily = 'xbox',
): XboxGamepadState {
  return {
    connectionStatus: 'connected',
    devicePresent: true,
    deviceName: 'Xbox Wireless Controller',
    device: {
      name: 'Xbox Wireless Controller',
      category: 'Xbox One',
      family,
      transport: 'usb',
      batteryPercentage: 80,
      batteryState: 'discharging',
    },
    settings,
  };
}

async function chooseSelectOption(
  trigger: string | HTMLElement,
  optionName: string | RegExp,
): Promise<void> {
  const combobox =
    typeof trigger === 'string' ? screen.getByRole('combobox', { name: trigger }) : trigger;
  fireEvent.keyDown(combobox, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: optionName }));
}

describe('XboxGamepadSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    mocks.state = null;
    mocks.loading = true;
    mocks.saving = false;
    mocks.error = null;
    mocks.previewListeners = [];
    mocks.profiles = [];
    mocks.profileLoadState = 'ready';
    mocks.remoteBots = [];
    mocks.devices = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        xboxGamepad: {
          setLayoutPreviewActive: mocks.setLayoutPreviewActive,
          onPreviewInput: (callback: (input: unknown) => void) => {
            mocks.previewListeners.push(callback);
            return () => {
              mocks.previewListeners = mocks.previewListeners.filter((item) => item !== callback);
            };
          },
        },
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('renders the controller while settings are still loading', () => {
    expect(() => render(<XboxGamepadSettings family="xbox" onBack={vi.fn()} />)).not.toThrow();
    expect(screen.getByTestId('xbox-gamepad-layout')).toBeTruthy();
  });

  it('renders the controller when a live state is missing layout', () => {
    mocks.state = loadedState({ deviceEnabled: true } as XboxGamepadSettingsModel);
    mocks.loading = false;
    expect(() => render(<XboxGamepadSettings family="xbox" onBack={vi.fn()} />)).not.toThrow();
    expect(screen.getByTestId('xbox-gamepad-layout')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /settings.shortcuts.xboxGamepad.familyControls.xbox.a/ }),
    ).toBeTruthy();
  });

  it('draws a DualSense pad on the PlayStation accessory page', () => {
    mocks.state = loadedState(createXboxGamepadDefaultSettings(), 'playstation');
    mocks.loading = false;
    render(<XboxGamepadSettings family="playstation" onBack={vi.fn()} />);
    expect(screen.getByTestId('playstation-gamepad-layout')).toBeTruthy();
    expect(screen.queryByTestId('xbox-gamepad-layout')).toBeNull();
  });

  it('draws Switch Pro art on the Nintendo accessory page', () => {
    mocks.state = loadedState(createXboxGamepadDefaultSettings(), 'nintendo');
    mocks.loading = false;
    render(<XboxGamepadSettings family="nintendo" onBack={vi.fn()} />);
    expect(screen.getByTestId('switch-pro-gamepad-layout')).toBeTruthy();
    expect(screen.queryByTestId('xbox-gamepad-layout')).toBeNull();
    expect(screen.queryByTestId('joycon-gamepad-layout')).toBeNull();
  });

  it('draws Joy-Con art when the connected Switch pad is a Joy-Con', () => {
    mocks.state = {
      ...loadedState(createXboxGamepadDefaultSettings(), 'nintendo'),
      deviceName: 'Joy-Con (L)',
      device: {
        ...loadedState().device,
        name: 'Joy-Con (L)',
        category: 'Nintendo Switch',
        family: 'nintendo',
      },
    };
    mocks.loading = false;
    render(<XboxGamepadSettings family="nintendo" onBack={vi.fn()} />);
    expect(screen.getByTestId('joycon-gamepad-layout')).toBeTruthy();
    expect(screen.queryByTestId('switch-pro-gamepad-layout')).toBeNull();
  });

  it('draws Ultimate C1 art on the generic accessory page and omits the xbox guide button', () => {
    mocks.state = loadedState(createXboxGamepadDefaultSettings(), 'generic');
    mocks.loading = false;
    render(<XboxGamepadSettings family="generic" onBack={vi.fn()} />);
    expect(screen.getByTestId('generic-gamepad-layout')).toBeTruthy();
    expect(screen.queryByTestId('xbox-gamepad-layout')).toBeNull();
    expect(screen.getByText('settings.shortcuts.genericGamepad.title')).toBeTruthy();
    expect(
      screen.queryByRole('button', {
        name: /settings.shortcuts.xboxGamepad.familyControls.generic.xbox/,
      }),
    ).toBeNull();
  });

  it.each(['xbox', 'playstation', 'nintendo', 'generic'] as const)(
    'binds a local and cross-computer buddy on %s using baseline Done modal without premature disk writes',
    async (family) => {
      mocks.state = loadedState(createXboxGamepadDefaultSettings(), family);
      mocks.loading = false;
      mocks.profiles = [
        { id: 'bot-local', name: 'Minnie', enabled: true, status: 'active', lastMessageAt: 200 },
      ];
      mocks.remoteBots = [
        {
          id: 'bot-remote',
          deviceId: 'mac-studio',
          deviceName: 'Mac Studio',
          name: 'Remote Pal',
          avatar: 'bot',
          avatarColor: '#000',
          description: '',
          preview: '',
          activityAt: 150,
          sessionId: null,
          online: true,
          connectionKnown: true,
        },
      ];
      mocks.devices = [{ deviceId: 'mac-studio', name: 'Mac Studio' }];

      render(<XboxGamepadSettings family={family} onBack={vi.fn()} />);
      fireEvent.click(
        screen.getByRole('button', {
          name: new RegExp(`settings\\.shortcuts\\.xboxGamepad\\.familyControls\\.${family}\\.a`),
        }),
      );

      const dialog = screen.getByRole('dialog');
      expect(
        within(dialog).getByRole('heading', {
          name: `settings.shortcuts.xboxGamepad.familyControls.${family}.a`,
        }),
      ).toBeTruthy();
      expect(
        within(dialog).getByRole('button', {
          name: 'settings.shortcuts.xboxGamepad.layout.editor.done',
        }),
      ).toBeTruthy();
      expect(
        within(dialog).queryByRole('button', {
          name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
        }),
      ).toBeNull();

      // Switching Function to Open buddy opens the buddy picker without writing yet.
      await chooseSelectOption(
        within(dialog).getByRole('combobox', {
          name: 'settings.shortcuts.xboxGamepad.actions.choose',
        }),
        'settings.shortcuts.workLouderCodex.actions.openBot',
      );
      expect(mocks.setSettings).not.toHaveBeenCalled();

      // Closing Done without picking a buddy leaves existing bindings untouched.
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: 'settings.shortcuts.xboxGamepad.layout.editor.done',
        }),
      );
      expect(mocks.setSettings).not.toHaveBeenCalled();

      // Re-open, pick Open buddy, then pick the cross-computer buddy -> writes immediately.
      fireEvent.click(
        screen.getByRole('button', {
          name: new RegExp(`settings\\.shortcuts\\.xboxGamepad\\.familyControls\\.${family}\\.a`),
        }),
      );
      const reopened = screen.getByRole('dialog');
      await chooseSelectOption(
        within(reopened).getByRole('combobox', {
          name: 'settings.shortcuts.xboxGamepad.actions.choose',
        }),
        'settings.shortcuts.workLouderCodex.actions.openBot',
      );
      await chooseSelectOption(
        within(reopened).getByRole('combobox', {
          name: 'settings.shortcuts.workLouderCodex.actions.chooseBot',
        }),
        /Remote Pal · Mac Studio/,
      );

      expect(mocks.setSettings).toHaveBeenCalledWith({
        layout: expect.objectContaining({
          buttons: expect.objectContaining({
            a: { type: 'bot', botId: 'bot-remote', deviceId: 'mac-studio' },
          }),
        }),
      });
    },
  );

  it('omits Open buddy on analog stick tilt directions while allowing it on stick click (ls)', async () => {
    mocks.state = loadedState(createXboxGamepadDefaultSettings(), 'xbox');
    mocks.loading = false;
    mocks.profiles = [{ id: 'bot-click', name: 'ClickBot', enabled: true, status: 'active' }];

    render(<XboxGamepadSettings family="xbox" onBack={vi.fn()} />);
    fireEvent.click(
      screen.getByRole('button', {
        name: /settings.shortcuts.xboxGamepad.familyControls.xbox.leftStick/,
      }),
    );

    const dialog = screen.getByRole('dialog');
    // Combobox order in custom left stick modal: [mode, up, right, down, left, ls].
    const actionSelects = within(dialog).getAllByRole('combobox', {
      name: 'settings.shortcuts.xboxGamepad.actions.choose',
    });
    expect(actionSelects).toHaveLength(5);

    // First 4 are analog stick tilt directions -> must NOT contain Open buddy.
    fireEvent.keyDown(actionSelects[0]!, { key: 'Enter' });
    expect(
      screen.queryByRole('option', {
        name: 'settings.shortcuts.workLouderCodex.actions.openBot',
      }),
    ).toBeNull();
    fireEvent.keyDown(document.activeElement ?? actionSelects[0]!, { key: 'Escape' });

    // Last one is stick click (ls) -> DOES allow Open buddy and persists to buttons.ls.
    await chooseSelectOption(
      actionSelects[4]!,
      'settings.shortcuts.workLouderCodex.actions.openBot',
    );
    await chooseSelectOption(
      within(dialog).getByRole('combobox', {
        name: 'settings.shortcuts.workLouderCodex.actions.chooseBot',
      }),
      'ClickBot',
    );

    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        buttons: expect.objectContaining({
          ls: { type: 'bot', botId: 'bot-click' },
        }),
      }),
    });
  });

  it('shows unavailable and paused status notices for bound gamepad buddies', () => {
    const settings = createXboxGamepadDefaultSettings();
    settings.layout = cloneXboxGamepadLayout(settings.layout);
    settings.layout.buttons.a = { type: 'bot', botId: 'bot-paused' };
    settings.layout.buttons.b = { type: 'bot', botId: 'bot-missing' };
    mocks.state = loadedState(settings, 'xbox');
    mocks.loading = false;
    mocks.profiles = [{ id: 'bot-paused', name: 'Sleepy', enabled: false, status: 'paused' }];

    render(<XboxGamepadSettings family="xbox" onBack={vi.fn()} />);

    // Accessible button label reflects resolved buddy status.
    expect(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.workLouderCodex\.actions\.botPausedNamed:Sleepy/,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.workLouderCodex\.actions\.botUnavailable/,
      }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.xboxGamepad\.familyControls\.xbox\.a/,
      }),
    );
    expect(screen.getByText('settings.shortcuts.workLouderCodex.actions.botPausedNotice')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.xboxGamepad.layout.editor.done',
      }),
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.xboxGamepad\.familyControls\.xbox\.b/,
      }),
    );
    expect(
      screen.getByText('settings.shortcuts.workLouderCodex.actions.botUnavailableNotice'),
    ).toBeTruthy();
  });
});
