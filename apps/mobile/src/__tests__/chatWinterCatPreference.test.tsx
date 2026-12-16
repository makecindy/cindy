// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lightColors } from '@/theme/tokens';

const h = vi.hoisted(() => ({
  platform: 'ios' as 'ios' | 'android',
  state: 'active',
  appState: new Set<(state: string) => void>(),
  alert: vi.fn(),
  storage: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: h.getItem,
    setItem: h.setItem,
  },
}));

vi.mock('@/theme', () => ({
  THEME_PREFERENCES: ['system', 'light', 'dark'],
  useTheme: () => ({
    colors: lightColors,
    mode: 'light',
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
  return {
    Alert: { alert: h.alert },
    AppState: {
      get currentState() { return h.state; },
      addEventListener: (_event: string, cb: (state: string) => void) => {
        h.appState.add(cb);
        return { remove: () => h.appState.delete(cb) };
      },
    },
    Platform: {
      get OS() {
        return h.platform;
      },
    },
    StyleSheet: { create: <T,>(styles: T) => styles },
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

import { __testing as chatWinterCatTesting, setChatWinterCatEnabled, useChatWinterCatEnabled, useChatWinterCatActive } from '@/theme/chatWinterCatPreference';
import AppearanceSettingsScreen from '../../app/settings/appearance';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('chatWinterCatPreference', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 11, 14));
    h.state = 'active';
    chatWinterCatTesting.reset();
    h.platform = 'ios';
    h.alert.mockReset();
    h.storage.clear();
    h.getItem.mockReset().mockImplementation(async (key: string) => h.storage.get(key) ?? null);
    h.setItem.mockReset().mockImplementation(async (key: string, value: string) => {
      h.storage.set(key, value);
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

  function Cat() {
    return useChatWinterCatActive() ? createElement('output') : null;
  }

  function showChat() {
    act(() => root.render(createElement('div', null, createElement(Cat), createElement(Cat))));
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
    expect(container.querySelectorAll('output')).toHaveLength(0);
    expect(h.appState.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(container.querySelectorAll('output')).toHaveLength(2);
    expect(h.getItem).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(31 * 86400000); });
    expect(container.querySelector('output')).toBeNull();
    expect(h.setItem).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(h.appState.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recomputes the season on resume in both directions and persists opt-out through restart and next December', async () => {
    showChat();
    await flush();
    expect(container.querySelectorAll('output')).toHaveLength(2);
    appState('background');
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date(2027, 0, 1));
    appState('active');
    expect(container.querySelector('output')).toBeNull();
    appState('background');
    vi.setSystemTime(new Date(2027, 11, 1));
    appState('active');
    expect(container.querySelectorAll('output')).toHaveLength(2);
    await act(async () => { await setChatWinterCatEnabled(false); });
    expect(container.querySelector('output')).toBeNull();
    act(() => root.render(null));
    chatWinterCatTesting.reset();
    vi.setSystemTime(new Date(2028, 11, 1));
    showChat();
    expect(container.querySelector('output')).toBeNull();
    await flush();
    expect(container.querySelector('output')).toBeNull();
    await act(async () => { await setChatWinterCatEnabled(true); });
    expect(container.querySelectorAll('output')).toHaveLength(2);
  });

  it('keeps the cat hidden when snow was disabled in an earlier version', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'false');
    showChat();
    await flush();
    expect(container.querySelector('output')).toBeNull();
    expect(h.setItem).not.toHaveBeenCalled();
  });

  it('never flashes the cat pending an old preference or while a read fails', async () => {
    let resolveRead!: (value: string) => void;
    h.getItem.mockRejectedValueOnce(new Error('busy')).mockImplementationOnce(() =>
      new Promise<string>(resolve => { resolveRead = resolve; }));
    showChat();
    await flush();
    expect(container.querySelector('output')).toBeNull();
    appState('background');
    appState('active');
    expect(container.querySelector('output')).toBeNull();
    await act(async () => { resolveRead('false'); });
    expect(container.querySelector('output')).toBeNull();
  });

  it('retries initial storage read after a transient failure and hydrates saved state', async () => {
    h.storage.set('cindy.mobile.chat-snow.v1', 'true');
    h.getItem.mockRejectedValueOnce(new Error('storage busy'));
    function Probe() {
      return createElement('output', { 'data-testid': 'probe' }, String(useChatWinterCatEnabled()));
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
      return createElement('output', { 'data-testid': 'probe' }, String(useChatWinterCatEnabled()));
    }

    act(() => root.render(createElement(Probe, { key: 'initial' })));
    let failedWrite!: Promise<void>;
    act(() => {
      failedWrite = setChatWinterCatEnabled(true);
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
      return createElement('output', { 'data-testid': 'probe' }, String(useChatWinterCatEnabled()));
    }

    act(() => root.render(createElement(Probe, { key: 'a' })));
    await flush();

    let commitWrite!: Promise<void>;
    act(() => {
      commitWrite = setChatWinterCatEnabled(true);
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
      return createElement('output', { 'data-testid': 'probe' }, String(useChatWinterCatEnabled()));
    }
    act(() => root.render(createElement(Probe)));
    await flush();

    h.setItem.mockRejectedValueOnce(new Error('disk full'));
    await act(async () => {
      await expect(setChatWinterCatEnabled(false)).rejects.toThrow('disk full');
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
      first = setChatWinterCatEnabled(true);
      second = setChatWinterCatEnabled(false);
    });
    await act(async () => {
      releaseFirst();
      await Promise.all([first, second]);
    });
    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('false');
    expect(h.storage.get('cindy.mobile.chat-snow.v1')).toBe('false');
  });

  it('shows the holiday cat save-failed copy on iOS and hides the switch on Android', async () => {
    h.platform = 'android';
    act(() => root.render(createElement(AppearanceSettingsScreen)));
    await flush();
    expect(container.querySelector('[data-testid="settings.appearance.chatWinterCat"]')).toBeNull();
    expect(h.getItem).not.toHaveBeenCalled();

    h.platform = 'ios';
    act(() => root.render(createElement(AppearanceSettingsScreen)));
    await flush();
    const button = container.querySelector('[data-testid="settings.appearance.chatWinterCat"]') as HTMLButtonElement | null;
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
      'settings.appearance.chatWinterCat',
      'settings.appearance.chatWinterCatSaveFailed',
    );
    expect(container.querySelector('[data-testid="settings.appearance.chatWinterCat"]')?.getAttribute('data-value')).toBe('true');
  });
});
