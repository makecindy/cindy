// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import settings from '@/i18n/locales/zh-CN/settings.json';
import { i18n } from '@/i18n';

const harness = vi.hoisted(() => ({
  openSettings: vi.fn(async () => undefined),
  appStateListeners: new Set<(state: string) => void>(),
  appStateCurrent: 'active',
  snapshot: {
    available: true,
    systemEnabled: false as boolean | null,
    armedUntilMs: 0,
    armed: false,
    remainingMinutes: 0,
  },
  arm: vi.fn(async () => 0),
  disarm: vi.fn(async () => undefined),
  stateListeners: new Set<() => void>(),
}));

vi.mock('react-native', async () => {
  const React = await import('react');
  type BoxProps = {
    children?: React.ReactNode;
    onPress?: () => void;
    testID?: string;
    disabled?: boolean;
  };
  const View = ({ children, testID }: BoxProps) => <div data-testid={testID}>{children}</div>;
  const Pressable = ({ children, disabled, onPress, testID }: BoxProps) => (
    <button data-testid={testID} disabled={disabled} onClick={disabled ? undefined : onPress} type="button">
      {children}
    </button>
  );
  return {
    AppState: {
      get currentState() {
        return harness.appStateCurrent;
      },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        harness.appStateListeners.add(listener);
        return {
          remove: () => {
            harness.appStateListeners.delete(listener);
          },
        };
      },
    },
    Linking: {
      openSettings: harness.openSettings,
    },
    Platform: {
      OS: 'ios',
      select: (v: Record<string, unknown>) => v.ios ?? v.default,
    },
    Pressable,
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
    View,
  };
});

vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  ChevronUp: () => null,
}));

vi.mock('@/platform/chrome', () => ({
  NativeSwitch: () => null,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
    <span data-testid={testID}>{children}</span>
  ),
  TextInput: ({
    onChangeText,
    placeholder,
    testID,
    value,
  }: {
    onChangeText?: (value: string) => void;
    placeholder?: string;
    testID?: string;
    value?: string;
  }) => (
    <textarea
      data-testid={testID}
      onChange={(event) => onChangeText?.(event.target.value)}
      placeholder={placeholder}
      value={value}
    />
  ),
}));

vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({
    action,
  }: {
    action: { disabled?: boolean; busy?: boolean; label: string; onPress?: () => void; testID?: string; tone?: string };
  }) => (
    <button
      data-testid={action.testID}
      data-tone={action.tone}
      disabled={Boolean(action.disabled || action.busy)}
      onClick={action.onPress}
      type="button"
    >
      {action.label}
    </button>
  ),
  StatusDot: ({ tone }: { tone: string }) => <span data-dot-tone={tone} />,
}));

vi.mock('@/session/listDisclosureTransition', async () => ({
  DisclosureItem: (await import('react-native')).View,
}));

vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsSubpage: ({
    children,
    testID,
    title,
  }: {
    children?: React.ReactNode;
    testID: string;
    title: string;
  }) => (
    <div data-testid={`${testID}.screen`}>
      <h1>{title}</h1>
      {children}
    </div>
  ),
}));

vi.mock('@/theme', () => ({
  useTheme: () => ({
    colors: {
      border: '#d7d7d4',
      destructive: '#d92d20',
      surfaceChip: '#e5e5e5',
      surfaceElevated: '#ffffff',
      textPlaceholder: '#c4c4c4',
      textPrimary: '#262626',
      textSecondary: '#737373',
      textTertiary: '#a3a3a3',
    },
    mode: 'light',
  }),
  useThemedStyles: (make: (colors: Record<string, string>) => unknown) => make({}),
}));

vi.mock('@/theme/useReadingStyles', () => ({
  useReadingThemedStyles: (make: (colors: Record<string, string>) => unknown) => make({}),
}));

vi.mock('@/voice-keyboard/voiceKeyboardController', () => ({
  armVoiceKeyboard: () => harness.arm(),
  disarmVoiceKeyboard: () => harness.disarm(),
  readVoiceKeyboardStatusSnapshot: () => ({ ...harness.snapshot }),
  subscribeVoiceKeyboardState: (listener: () => void) => {
    harness.stateListeners.add(listener);
    return () => {
      harness.stateListeners.delete(listener);
    };
  },
}));

import VoiceKeyboardSettingsScreen from '../../app/settings/voice-keyboard';

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  harness.openSettings.mockClear();
  harness.arm.mockReset();
  harness.arm.mockResolvedValue(0);
  harness.disarm.mockClear();
  harness.appStateListeners.clear();
  harness.stateListeners.clear();
  harness.appStateCurrent = 'active';
  harness.snapshot = {
    available: true,
    systemEnabled: false,
    armedUntilMs: 0,
    armed: false,
    remainingMinutes: 0,
  };
});

afterEach(() => {
  cleanup();
});

describe('VoiceKeyboardSettingsScreen', () => {
  it('renders an unavailable fallback when the native voice keyboard is disabled', () => {
    harness.snapshot.available = false;
    const page = render(<VoiceKeyboardSettingsScreen />);
    expect(page.getByTestId('settings.voiceKeyboard.unavailableRow')).toBeTruthy();
    expect(page.queryByTestId('settings.voiceKeyboard.openSettingsButton')).toBeNull();
  });

  it('guides through opening iOS Settings, arming the voice channel, and trying the keyboard', async () => {
    const page = render(<VoiceKeyboardSettingsScreen />);

    expect(page.getByText(settings.voiceKeyboard.statusNotAdded)).toBeTruthy();
    const openBtn = page.getByTestId('settings.voiceKeyboard.openSettingsButton');
    expect(openBtn.getAttribute('data-tone')).toBe('primary');

    fireEvent.click(openBtn);
    expect(harness.openSettings).toHaveBeenCalledTimes(1);

    harness.snapshot = {
      available: true,
      systemEnabled: true,
      armedUntilMs: 0,
      armed: false,
      remainingMinutes: 0,
    };
    act(() => {
      for (const listener of harness.appStateListeners) {
        listener('active');
      }
    });

    expect(page.getByText(settings.voiceKeyboard.statusAdded)).toBeTruthy();
    expect(page.getByTestId('settings.voiceKeyboard.openSettingsButton').getAttribute('data-tone')).toBe('secondary');
    expect(page.getByTestId('settings.voiceKeyboard.armButton').getAttribute('data-tone')).toBe('primary');

    fireEvent.click(page.getByTestId('settings.voiceKeyboard.armButton'));
    await waitFor(() => {
      expect(page.getByTestId('settings.voiceKeyboard.armFailedMessage')).toBeTruthy();
    });
    fireEvent.click(page.getByTestId('settings.voiceKeyboard.openMicSettings'));
    expect(harness.openSettings).toHaveBeenCalledTimes(2);

    harness.arm.mockImplementationOnce(async () => {
      harness.snapshot = {
        available: true,
        systemEnabled: true,
        armedUntilMs: Date.now() + 12 * 60_000,
        armed: true,
        remainingMinutes: 12,
      };
      return harness.snapshot.armedUntilMs;
    });

    fireEvent.click(page.getByTestId('settings.voiceKeyboard.armButton'));
    await waitFor(() => {
      expect(page.getByTestId('settings.voiceKeyboard.disarmRow')).toBeTruthy();
    });
    expect(page.getByText('已开启 · 剩余 12 分钟')).toBeTruthy();

    fireEvent.click(page.getByTestId('settings.voiceKeyboard.disarmRow'));
    expect(harness.disarm).toHaveBeenCalledTimes(1);

    const input = page.getByTestId('settings.voiceKeyboard.tryInput');
    fireEvent.change(input, { target: { value: '测试一句语音输入' } });
    const clearBtn = page.getByTestId('settings.voiceKeyboard.clearDraftButton');
    fireEvent.click(clearBtn);
    expect((input as HTMLTextAreaElement).value).toBe('');
  });
});
