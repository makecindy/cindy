// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkColors, lightColors, type ThemeMode } from '@/theme/tokens';

const h = vi.hoisted(() => ({
  platform: 'ios' as 'ios' | 'android',
  focused: true,
  animating: true,
  mode: 'light' as ThemeMode,
  alert: vi.fn(),
  storage: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  layoutCallbacks: [] as Array<(width: number) => void>,
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: h.getItem,
    setItem: h.setItem,
    removeItem: h.removeItem,
  },
}));

vi.mock('expo-router', () => ({
  useIsFocused: () => h.focused,
}));

vi.mock('@/hooks/useLoopingAnimation', () => ({
  useLoopingAnimation: (enabled = true) => enabled && h.animating,
}));

vi.mock('@/theme', () => ({
  THEME_PREFERENCES: ['system', 'light', 'dark'],
  useTheme: () => ({
    colors: h.mode === 'dark' ? darkColors : lightColors,
    mode: h.mode,
    preference: 'system',
    setPreference: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock('react-native', () => {
  class AnimatedValue {
    value: number;
    constructor(value: number) {
      this.value = value;
    }
    interpolate() {
      return this;
    }
  }
  const animatedNode = () => ({ interpolate: () => animatedNode() });
  return {
    Alert: { alert: h.alert },
    Animated: {
      Value: AnimatedValue,
      View: ({ style }: { style?: unknown }) => createElement('span', { 'data-flake': 'true', 'data-style': JSON.stringify(style) }),
      add: () => animatedNode(),
      modulo: () => animatedNode(),
      timing: () => ({ start: vi.fn(), stop: vi.fn() }),
      loop: () => ({ start: vi.fn(), stop: vi.fn() }),
    },
    Easing: { linear: (v: number) => v },
    Platform: {
      get OS() {
        return h.platform;
      },
    },
    StyleSheet: { create: <T,>(styles: T) => styles },
    View: ({
      children,
      onLayout,
      pointerEvents,
      accessibilityElementsHidden,
      importantForAccessibility,
      style,
      testID,
    }: {
      children?: ReactNode;
      onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
      pointerEvents?: string;
      accessibilityElementsHidden?: boolean;
      importantForAccessibility?: string;
      style?: unknown;
      testID?: string;
    }) => {
      if (onLayout) h.layoutCallbacks.push(width => onLayout({ nativeEvent: { layout: { width } } }));
      return createElement('div', {
        'data-testid': testID,
        'data-pointer-events': pointerEvents,
        'data-a11y-hidden': String(Boolean(accessibilityElementsHidden)),
        'data-important-a11y': importantForAccessibility,
        'data-style': JSON.stringify(style),
      }, children);
    },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});

vi.mock('react-native-svg', () => ({
  default: ({ children }: { children?: ReactNode }) => createElement('svg', { 'data-snowcap': 'true' }, children),
  Path: (props: Record<string, unknown>) => createElement('path', {
    'data-fill': String(props.fill ?? ''),
    'data-fill-opacity': String(props.fillOpacity ?? ''),
    'data-stroke': String(props.stroke ?? ''),
    'data-stroke-opacity': String(props.strokeOpacity ?? ''),
  }),
}));

vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  usesNativePullDownMenu: () => false,
}));
vi.mock('@/settings/AppIconSettings', () => ({
  AppIconSettings: () => null,
  useAppIconChoice: () => null,
}));
vi.mock('@/settings/ReadingAppearanceSettings', () => ({
  ReadingAppearancePreview: () => null,
  ReadingSizeSetting: () => null,
  StatusColorsSetting: () => null,
}));
vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsSubpage: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
vi.mock('@/settings/UserBubbleSettings', () => ({
  UserBubbleSettings: () => null,
}));
vi.mock('@/session/contextSheetModel', () => ({
  computeContextSheetSnapHeights: () => ({ half: 300, full: 600 }),
}));
vi.mock('@/session/MobileChoicePickerList', () => ({
  MobileChoicePickerList: () => null,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  ActionInfoRow: () => null,
  ChoicePickerRow: () => null,
  SettingsGroup: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SettingsSwitchRow: ({
    label,
    onValueChange,
    switchTestID,
    value,
  }: {
    label: string;
    onValueChange: (value: boolean) => void;
    switchTestID?: string;
    value: boolean;
  }) => createElement('button', {
    'data-testid': switchTestID,
    'data-value': String(value),
    onClick: () => onValueChange(!value),
  }, label),
}));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: () => null }));
vi.mock('@/theme/wallpaper', () => ({
  supportsAppWallpaper: () => true,
  useAppWallpaper: () => ({ selected: 'none' }),
}));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => vi.fn() }));

import { ChatSnow } from '@/session/ChatSnow';
import { __testing as chatSnowTesting, setChatSnowEnabled, useChatSnowEnabled } from '@/theme/chatSnowPreference';
import AppearanceSettingsScreen from '../../app/settings/appearance';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('chatSnowPreference and ChatSnow', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    chatSnowTesting.reset();
    h.platform = 'ios';
    h.focused = true;
    h.animating = true;
    h.mode = 'light';
    h.alert.mockReset();
    h.storage.clear();
    h.layoutCallbacks = [];
    h.getItem.mockReset().mockImplementation(async (key: string) => h.storage.get(key) ?? null);
    h.setItem.mockReset().mockImplementation(async (key: string, value: string) => {
      h.storage.set(key, value);
    });
    h.removeItem.mockReset().mockImplementation(async (key: string) => {
      h.storage.delete(key);
    });
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('retries initial storage read after a transient failure and hydrates saved state', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');
    h.getItem.mockRejectedValueOnce(new Error('storage busy'));
    function Probe() {
      return createElement('output', { 'data-testid': 'probe' }, String(useChatSnowEnabled()));
    }

    act(() => root.render(createElement(Probe, { key: 'first' })));
    await flush();
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('false');
    expect(h.getItem).toHaveBeenCalledTimes(1);

    act(() => root.render(createElement(Probe, { key: 'second' })));
    await flush();
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('true');
    expect(h.getItem).toHaveBeenCalledTimes(2);
  });

  it('rolls back on write failure and serializes rapid toggles without inverting state', async () => {
    function Probe() {
      return createElement('output', { 'data-testid': 'probe' }, String(useChatSnowEnabled()));
    }
    act(() => root.render(createElement(Probe)));
    await flush();

    h.setItem.mockRejectedValueOnce(new Error('disk full'));
    await act(async () => {
      await expect(setChatSnowEnabled(true)).rejects.toThrow('disk full');
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('false');
    expect(h.storage.has('cindy.mobile.chat-snow.v1')).toBe(false);

    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    h.setItem.mockImplementationOnce(async (key: string, value: string) => {
      await gate;
      h.storage.set(key, value);
    });
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = setChatSnowEnabled(true);
      second = setChatSnowEnabled(false);
    });
    await act(async () => {
      releaseFirst();
      await Promise.all([first, second]);
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('false');
    expect(h.storage.has('cindy.mobile.chat-snow.v1')).toBe(false);
  });

  it('shows the dedicated snow save-failed copy on iOS and hides the switch on Android', async () => {
    h.platform = 'android';
    act(() => root.render(createElement(AppearanceSettingsScreen)));
    await flush();
    expect(container.querySelector('[data-testid="settings.appearance.chatSnow"]')).toBeNull();
    expect(h.getItem).not.toHaveBeenCalled();

    h.platform = 'ios';
    act(() => root.render(createElement(AppearanceSettingsScreen)));
    await flush();
    const button = container.querySelector('[data-testid="settings.appearance.chatSnow"]') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button?.getAttribute('data-value')).toBe('false');

    h.setItem.mockRejectedValueOnce(new Error('write error'));
    await act(async () => {
      button?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(h.alert).toHaveBeenCalledWith(
      'settings.appearance.chatSnow',
      'settings.appearance.chatSnowSaveFailed',
    );
    expect(container.querySelector('[data-testid="settings.appearance.chatSnow"]')?.getAttribute('data-value')).toBe('false');
  });

  it('gates ChatSnow on iOS, focus, reduced motion, and softens dark-mode snowcap contrast', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');

    h.platform = 'android';
    act(() => root.render(createElement(ChatSnow)));
    await flush();
    expect(container.querySelector('[data-testid="chatSnow"]')).toBeNull();
    expect(h.getItem).not.toHaveBeenCalled();

    h.platform = 'ios';
    h.mode = 'dark';
    act(() => root.render(createElement(ChatSnow, { inset: 48 })));
    await flush();
    const layer = container.querySelector('[data-testid="chatSnow"]');
    expect(layer).not.toBeNull();
    expect(layer?.getAttribute('data-pointer-events')).toBe('none');
    expect(layer?.getAttribute('data-a11y-hidden')).toBe('true');
    expect(layer?.getAttribute('data-important-a11y')).toBe('no-hide-descendants');
    expect(layer?.getAttribute('data-style')).toContain('"left":60');

    act(() => {
      h.layoutCallbacks[h.layoutCallbacks.length - 1]?.(350);
    });
    expect(container.querySelectorAll('[data-flake="true"]').length).toBe(10);
    const fillPath = container.querySelector('svg path');
    expect(fillPath?.getAttribute('data-fill')).toBe(darkColors.textPrimary);
    expect(Number(fillPath?.getAttribute('data-fill-opacity'))).toBeLessThan(0.6);

    h.animating = false;
    act(() => root.render(createElement(ChatSnow, { inset: 48 })));
    expect(container.querySelectorAll('[data-flake="true"]').length).toBe(0);
    expect(container.querySelector('svg[data-snowcap="true"]')).not.toBeNull();

    h.focused = false;
    act(() => root.render(createElement(ChatSnow, { inset: 48 })));
    expect(container.querySelector('[data-testid="chatSnow"]')).toBeNull();
  });

  it('mounts ChatSnow on new session, direct session, and group chat composers', () => {
    for (const file of [
      'app/sessions/new.tsx',
      'app/sessions/[sessionId].tsx',
      'src/session/BotGroupComposer.tsx',
    ]) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(source).toContain('<ChatSnow');
    }
  });
});
