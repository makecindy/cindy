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
  state: 'active',
  appState: new Set<(state: string) => void>(),
  animating: true,
  mode: 'light' as ThemeMode,
  alert: vi.fn(),
  storage: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: h.getItem,
    setItem: h.setItem,
    removeItem: h.removeItem,
  },
}));

vi.mock('react-native-reanimated', async () => {
  const { View } = await import('react-native');
  return { default: { View }, useAnimatedStyle: (style: () => object) => style() };
});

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

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyChatSnow' ? {} : null,
  requireNativeViewManager: () => ({ scene, dark, pointerEvents }: { scene: string; dark: boolean; pointerEvents: string }) =>
    createElement('span', { 'data-scene': scene, 'data-dark': String(dark), 'data-pointer-events': pointerEvents }),
}));

vi.mock('react-native', () => {
  return {
    Alert: { alert: h.alert },
    AppState: {
      get currentState() { return h.state; },
      addEventListener: (_event: string, cb: (state: string) => void) => {
        h.appState.add(cb);
        return { remove: () => h.appState.delete(cb) };
      },
    },
    Image: ({ style, source }: { style: unknown; source: string }) =>
      createElement('img', { src: source, 'data-style': JSON.stringify(style) }),
    Platform: {
      get OS() {
        return h.platform;
      },
    },
    StyleSheet: { create: <T,>(styles: T) => styles },
    View: ({
      children,
      pointerEvents,
      accessibilityElementsHidden,
      importantForAccessibility,
      style,
      testID,
    }: {
      children?: ReactNode;
      pointerEvents?: string;
      accessibilityElementsHidden?: boolean;
      importantForAccessibility?: string;
      style?: unknown;
      testID?: string;
    }) => {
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

import {
  ChatSnowcap,
  ChatSnowfall,
} from '@/session/ChatSnow';
import { __testing as chatSnowTesting, setChatSnowEnabled, useChatSnowEnabled } from '@/theme/chatSnowPreference';
import AppearanceSettingsScreen from '../../app/settings/appearance';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('chatSnowPreference, ChatSnowfall, and ChatSnowcap', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 11, 14));
    h.state = 'active';
    chatSnowTesting.reset();
    h.platform = 'ios';
    h.focused = true;
    h.animating = true;
    h.mode = 'light';
    h.alert.mockReset();
    h.storage.clear();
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
    vi.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function showChat() {
    act(() => root.render(createElement('div', null, createElement(ChatSnowfall),
      createElement(ChatSnowcap), createElement(ChatSnowcap, { button: true }))));
  }

  function appState(state: string) {
    act(() => {
      h.state = state;
      h.appState.forEach(notify => notify(state));
    });
  }

  it('starts only at local December midnight and stops at local New Year with one shared clock', async () => {
    vi.setSystemTime(new Date(2026, 10, 30, 23, 59, 59));
    showChat();
    await flush();
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(h.appState.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(container.querySelector('[data-scene="field"]')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(31 * 86400000); });
    expect(container.querySelector('[data-scene], img')).toBeNull();
    expect(h.setItem).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(h.appState.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recomputes the season on resume in both directions and persists opt-out through restart and next December', async () => {
    showChat();
    await flush();
    expect(container.querySelectorAll('img')).toHaveLength(2);
    appState('background');
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date(2027, 0, 1));
    appState('active');
    expect(container.querySelector('[data-scene], img')).toBeNull();
    appState('background');
    vi.setSystemTime(new Date(2027, 11, 1));
    appState('active');
    expect(container.querySelectorAll('img')).toHaveLength(2);
    await act(async () => { await setChatSnowEnabled(false); });
    expect(container.querySelector('[data-scene], img')).toBeNull();
    act(() => root.render(null));
    chatSnowTesting.reset();
    vi.setSystemTime(new Date(2028, 11, 1));
    showChat();
    expect(container.querySelector('[data-scene], img')).toBeNull();
    await flush();
    expect(container.querySelector('[data-scene], img')).toBeNull();
    await act(async () => { await setChatSnowEnabled(true); });
    expect(container.querySelectorAll('img')).toHaveLength(2);
  });

  it('never flashes snow pending an old preference or while a read fails', async () => {
    let resolveRead!: (value: string) => void;
    h.getItem.mockRejectedValueOnce(new Error('busy')).mockImplementationOnce(() =>
      new Promise<string>(resolve => { resolveRead = resolve; }));
    showChat();
    await flush();
    expect(container.querySelector('[data-scene], img')).toBeNull();
    appState('background');
    appState('active');
    expect(container.querySelector('[data-scene], img')).toBeNull();
    await act(async () => { resolveRead('false'); });
    expect(container.querySelector('[data-scene], img')).toBeNull();
  });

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

  it('hydrates saved state on retry after both initial read and optimistic write fail and roll back', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');
    let failInitialRead!: (reason: Error) => void;
    h.getItem.mockImplementationOnce(() => new Promise<string | null>((_resolve, reject) => {
      failInitialRead = reject;
    }));
    h.setItem.mockRejectedValueOnce(new Error('storage offline'));

    function Probe() {
      return createElement('output', { 'data-testid': 'probe' }, String(useChatSnowEnabled()));
    }

    act(() => root.render(createElement(Probe, { key: 'initial' })));
    let failedWrite!: Promise<void>;
    act(() => {
      failedWrite = setChatSnowEnabled(true);
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('true');

    await act(async () => {
      failInitialRead(new Error('read offline'));
      await expect(failedWrite).rejects.toThrow('storage offline');
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('false');

    act(() => root.render(createElement(Probe, { key: 'recovered' })));
    await flush();
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('true');
    expect(h.getItem).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale read that resolves after a newer write already committed', async () => {
    h.getItem.mockRejectedValueOnce(new Error('initial read failed'));
    h.getItem.mockRejectedValueOnce(new Error('write-time read failed'));
    let releaseStaleRead!: (value: string | null) => void;
    h.getItem.mockImplementationOnce(() => new Promise<string | null>(resolve => {
      releaseStaleRead = resolve;
    }));
    let releaseWrite!: () => void;
    h.setItem.mockImplementationOnce((key: string, value: string) => new Promise<void>(resolve => {
      releaseWrite = () => {
        h.storage.set(key, value);
        resolve();
      };
    }));

    function Probe() {
      return createElement('output', { 'data-testid': 'probe' }, String(useChatSnowEnabled()));
    }

    act(() => root.render(createElement(Probe, { key: 'a' })));
    await flush();

    let commitWrite!: Promise<void>;
    act(() => {
      commitWrite = setChatSnowEnabled(true);
    });
    await flush();

    act(() => root.render(createElement(Probe, { key: 'b' })));
    await flush();
    await act(async () => {
      releaseWrite();
      await commitWrite;
    });
    await act(async () => {
      releaseStaleRead('false');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('true');
  });

  it('rolls back on write failure and serializes rapid toggles without inverting state', async () => {
    function Probe() {
      return createElement('output', { 'data-testid': 'probe' }, String(useChatSnowEnabled()));
    }
    act(() => root.render(createElement(Probe)));
    await flush();

    h.setItem.mockRejectedValueOnce(new Error('disk full'));
    await act(async () => {
      await expect(setChatSnowEnabled(false)).rejects.toThrow('disk full');
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('true');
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
    expect(h.storage.get('cindy.mobile.chat-snow.v1')).toBe('false');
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
    expect(button?.getAttribute('data-value')).toBe('true');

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
    expect(container.querySelector('[data-testid="settings.appearance.chatSnow"]')?.getAttribute('data-value')).toBe('true');
  });

  it('fills the chat with a single native field and gates on iOS, focus, and looping animation', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');

    h.platform = 'android';
    act(() => root.render(createElement(ChatSnowfall)));
    await flush();
    expect(container.querySelector('[data-testid="chatSnowfall"]')).toBeNull();
    expect(h.getItem).not.toHaveBeenCalled();

    h.platform = 'ios';
    h.mode = 'dark';
    act(() => root.render(createElement(ChatSnowfall)));
    await flush();
    const field = container.querySelector('[data-testid="chatSnowfall"]');
    expect(field).not.toBeNull();
    expect(field?.getAttribute('data-pointer-events')).toBe('none');
    expect(field?.getAttribute('data-a11y-hidden')).toBe('true');
    expect(field?.getAttribute('data-important-a11y')).toBe('no-hide-descendants');
    expect(field?.getAttribute('data-style')).toContain('"overflow":"hidden"');
    expect(field?.getAttribute('data-style')).toContain('"top":0');
    expect(field?.getAttribute('data-style')).toContain('"bottom":0');

    const scene = field?.querySelector('[data-scene="field"]');
    expect(scene?.getAttribute('data-dark')).toBe('true');
    expect(scene?.getAttribute('data-pointer-events')).toBe('none');
    act(() => root.render(createElement(ChatSnowfall)));
    expect(field?.querySelector('[data-scene="field"]')).toBe(scene);
    h.animating = false;
    act(() => root.render(createElement(ChatSnowfall)));
    expect(container.querySelector('[data-scene]')).toBeNull();
    h.animating = true;
    h.focused = false;
    act(() => root.render(createElement(ChatSnowfall)));
    expect(container.querySelector('[data-testid="chatSnowfall"]')).toBeNull();
  });

  it('renders ChatSnowcap perched with inset, opaque desktop texture, and static reduced-motion fallback', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');

    h.platform = 'android';
    act(() => root.render(createElement(ChatSnowcap, { inset: 48 })));
    await flush();
    expect(container.querySelector('[data-testid="chatSnowcap"]')).toBeNull();
    expect(h.getItem).not.toHaveBeenCalled();

    h.platform = 'ios';
    h.mode = 'dark';
    h.animating = false;
    act(() => root.render(createElement(ChatSnowcap, { inset: 48 })));
    await flush();
    const cap = container.querySelector('[data-testid="chatSnowcap"]');
    expect(cap).not.toBeNull();
    expect(cap?.getAttribute('data-pointer-events')).toBe('none');
    expect(cap?.getAttribute('data-a11y-hidden')).toBe('true');
    expect(cap?.getAttribute('data-important-a11y')).toBe('no-hide-descendants');
    expect(cap?.getAttribute('data-style')).toContain('"left":60');

    const image = cap?.querySelector('img');
    expect(image?.getAttribute('src')).toContain('chat-snow-rim.png');
    expect(image?.getAttribute('data-style')).not.toContain('opacity');
    expect(container.querySelector('svg')).toBeNull();

    h.focused = false;
    act(() => root.render(createElement(ChatSnowcap, { inset: 48 })));
    expect(container.querySelector('[data-testid="chatSnowcap"]')).toBeNull();
  });

  it('keeps separate button and rim landings until the attachment joins the input', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');
    const render = (split: boolean) => act(() => root.render(createElement('div', null,
      split && createElement(ChatSnowcap, { button: true }),
      createElement(ChatSnowcap, { inset: split ? 63 : 0 }),
    )));
    render(true);
    await flush();
    const button = '[data-testid="chatSnowButton"]';
    const rim = '[data-testid="chatSnowcap"]';
    expect(container.querySelector(button)?.getAttribute('data-pointer-events')).toBe('none');
    expect(container.querySelector(button + ' [data-scene="button"]')).not.toBeNull();
    expect(container.querySelector(rim + ' [data-scene="rim"]')).not.toBeNull();
    expect(container.querySelector(rim)?.getAttribute('data-style')).toContain('"left":75');
    h.animating = false;
    render(true);
    expect(container.querySelectorAll('img')).toHaveLength(2);
    const arc = container.querySelector(button + ' img');
    expect(arc?.getAttribute('src')).toContain('chat-snow-button.png');
    expect(arc?.getAttribute('data-style')).toContain('"top":"-20%"');
    expect(arc?.getAttribute('data-style')).not.toContain('opacity');
    expect(container.querySelector('[data-scene]')).toBeNull();
    render(false);
    expect(container.querySelector(button)).toBeNull();
    expect(container.querySelector(rim)?.getAttribute('data-style')).toContain('"left":12');
    await act(async () => { await setChatSnowEnabled(false); });
    expect(container.querySelector('img')).toBeNull();
  });

  it('mounts ChatSnowfall in all three chat panes and ChatSnowcap on all three composers', () => {
    for (const file of [
      'app/sessions/new.tsx',
      'app/sessions/[sessionId].tsx',
      'src/session/BotGroupChatScreen.tsx',
    ]) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(source).toContain('<ChatSnowfall');
    }
    for (const file of [
      'app/sessions/new.tsx',
      'app/sessions/[sessionId].tsx',
      'src/session/BotGroupComposer.tsx',
    ]) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(source).toContain('<ChatSnowcap');
    }
  });
});
