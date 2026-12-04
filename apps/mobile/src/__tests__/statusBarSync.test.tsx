// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const statusBarRuntime = vi.hoisted(() => ({
  os: 'android' as 'android' | 'ios' | 'web',
  currentAppState: 'active' as 'active' | 'background' | 'inactive',
  appStateListeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
  appearanceListeners: new Set<(prefs: { colorScheme: 'light' | 'dark' | null }) => void>(),
  setStyle: vi.fn(),
}));

vi.mock('expo-status-bar', () => ({
  StatusBar: Object.assign(() => null, {
    setStyle: statusBarRuntime.setStyle,
  }),
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return statusBarRuntime.os;
    },
  },
  AppState: {
    get currentState() {
      return statusBarRuntime.currentAppState;
    },
    addEventListener: (_event: string, listener: (state: 'active' | 'background' | 'inactive') => void) => {
      statusBarRuntime.appStateListeners.add(listener);
      return {
        remove: () => {
          statusBarRuntime.appStateListeners.delete(listener);
        },
      };
    },
  },
  Appearance: {
    addChangeListener: (listener: (prefs: { colorScheme: 'light' | 'dark' | null }) => void) => {
      statusBarRuntime.appearanceListeners.add(listener);
      return {
        remove: () => {
          statusBarRuntime.appearanceListeners.delete(listener);
        },
      };
    },
  },
}));

import {
  ANDROID_STATUS_BAR_SETTLE_MS,
  isLoginStageSegment,
  resolveStatusBarStyle,
  useAndroidStatusBarSync,
  type ResolvedStatusBarStyle,
} from '@/theme/statusBarSync';

function SyncHarness({ style }: { style: ResolvedStatusBarStyle }) {
  useAndroidStatusBarSync(style);
  return null;
}

/**
 * 测试价值
 * - 生产入口与可观察结果：调用 `resolveStatusBarStyle` 与 `useAndroidStatusBarSync`，
 *   验证浅色/深色主题、Android 启动红底交接、登录首启浅色门、前后台恢复与
 *   `Appearance` 变更下对 `StatusBar.setStyle` 的调用序列，以及 iOS 侧严格不触发全局调用。
 * - Bug／规则依据：Android（含红米 K90 澎湃 OS 4）浅色模式下状态栏文字/图标停留在白色看不清，
 *   以及 iOS 27 禁止调用 RN StatusBar 全局 API 的既有约束。
 * - 现有覆盖缺口：此前仅有 `statusBarVcMigration.test.ts` 的静态守卫，没有对 Android 状态栏
 *   样式解析、前台恢复重同步与定时器防竞态的行为单测。
 * - 最小失败输入：浅色模式从后台回到前台或切换主题时不再重新下发 `'dark'`，或在 iOS 上误调
 *   `StatusBar.setStyle`。
 * - tier：unit；纯进程内 fake timer + 组件挂载，不依赖原生模拟器。
 */
describe('resolveStatusBarStyle', () => {
  it.each([
    {
      name: 'Android light mode on normal screen uses dark icons',
      input: {
        platform: 'android',
        mode: 'light' as const,
        splashActive: false,
        showNativeBridge: false,
        stageTheme: 'light' as const,
        inAuthGroup: false,
      },
      expected: 'dark',
    },
    {
      name: 'Android dark mode on normal screen uses light icons',
      input: {
        platform: 'android',
        mode: 'dark' as const,
        splashActive: false,
        showNativeBridge: false,
        stageTheme: 'dark' as const,
        inAuthGroup: false,
      },
      expected: 'light',
    },
    {
      name: 'Android keeps light icons while red native splash bridge is visible',
      input: {
        platform: 'android',
        mode: 'light' as const,
        splashActive: true,
        showNativeBridge: true,
        stageTheme: 'light' as const,
        inAuthGroup: false,
      },
      expected: 'light',
    },
    {
      name: 'Android switches to dark icons once light splash stage replaces native bridge',
      input: {
        platform: 'android',
        mode: 'light' as const,
        splashActive: true,
        showNativeBridge: false,
        stageTheme: 'light' as const,
        inAuthGroup: false,
      },
      expected: 'dark',
    },
    {
      name: 'Android login first-launch light gate uses dark icons even when system mode is dark',
      input: {
        platform: 'android',
        mode: 'dark' as const,
        splashActive: false,
        showNativeBridge: false,
        stageTheme: 'light' as const,
        inAuthGroup: true,
      },
      expected: 'dark',
    },
    {
      name: 'Android add-account route under first-launch light gate uses dark icons even when system mode is dark',
      input: {
        platform: 'android',
        mode: 'dark' as const,
        splashActive: false,
        showNativeBridge: false,
        stageTheme: 'light' as const,
        inAuthGroup: isLoginStageSegment('add-account'),
      },
      expected: 'dark',
    },
    {
      name: 'Android non-login route follows global dark mode',
      input: {
        platform: 'android',
        mode: 'dark' as const,
        splashActive: false,
        showNativeBridge: false,
        stageTheme: 'light' as const,
        inAuthGroup: isLoginStageSegment('settings'),
      },
      expected: 'light',
    },
    {
      name: 'Android keeps light icons while red native bridge covers a light enterprise custom splash',
      input: {
        platform: 'android',
        mode: 'light' as const,
        splashActive: true,
        showNativeBridge: true,
        stageTheme: 'light' as const,
        inAuthGroup: false,
        customSplashStatusBarStyle: 'dark' as const,
      },
      expected: 'light',
    },
    {
      name: 'Android applies enterprise custom splash status bar style once native bridge clears',
      input: {
        platform: 'android',
        mode: 'dark' as const,
        splashActive: true,
        showNativeBridge: false,
        stageTheme: 'dark' as const,
        inAuthGroup: false,
        customSplashStatusBarStyle: 'dark' as const,
      },
      expected: 'dark',
    },
    {
      name: 'iOS ignores Android native bridge flag and follows stage theme during splash',
      input: {
        platform: 'ios',
        mode: 'light' as const,
        splashActive: true,
        showNativeBridge: true,
        stageTheme: 'light' as const,
        inAuthGroup: false,
      },
      expected: 'dark',
    },
  ])('$name', ({ input, expected }) => {
    expect(resolveStatusBarStyle(input)).toBe(expected);
  });
});

describe('useAndroidStatusBarSync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    statusBarRuntime.os = 'android';
    statusBarRuntime.currentAppState = 'active';
    statusBarRuntime.appStateListeners.clear();
    statusBarRuntime.appearanceListeners.clear();
    statusBarRuntime.setStyle.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('applies immediately and once more after settle delay on mount, foreground resume, and appearance change', () => {
    const view = render(<SyncHarness style="dark" />);
    expect(statusBarRuntime.setStyle).toHaveBeenCalledTimes(1);
    expect(statusBarRuntime.setStyle).toHaveBeenLastCalledWith('dark');

    act(() => {
      vi.advanceTimersByTime(ANDROID_STATUS_BAR_SETTLE_MS);
    });
    expect(statusBarRuntime.setStyle).toHaveBeenCalledTimes(2);
    expect(statusBarRuntime.setStyle).toHaveBeenLastCalledWith('dark');

    // Background -> active (HyperOS resume reset) re-applies immediately + settle retry.
    statusBarRuntime.setStyle.mockClear();
    act(() => {
      for (const listener of statusBarRuntime.appStateListeners) listener('background');
    });
    expect(statusBarRuntime.setStyle).not.toHaveBeenCalled();

    act(() => {
      for (const listener of statusBarRuntime.appStateListeners) listener('active');
    });
    expect(statusBarRuntime.setStyle).toHaveBeenCalledTimes(1);
    expect(statusBarRuntime.setStyle).toHaveBeenLastCalledWith('dark');
    act(() => {
      vi.advanceTimersByTime(ANDROID_STATUS_BAR_SETTLE_MS);
    });
    expect(statusBarRuntime.setStyle).toHaveBeenCalledTimes(2);

    // Native uiMode / Appearance change (e.g. AppCompatDelegate.setDefaultNightMode) re-applies.
    statusBarRuntime.setStyle.mockClear();
    act(() => {
      for (const listener of statusBarRuntime.appearanceListeners) {
        listener({ colorScheme: 'light' });
      }
    });
    expect(statusBarRuntime.setStyle).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(ANDROID_STATUS_BAR_SETTLE_MS);
    });
    expect(statusBarRuntime.setStyle).toHaveBeenCalledTimes(2);

    view.unmount();
    expect(statusBarRuntime.appStateListeners.size).toBe(0);
    expect(statusBarRuntime.appearanceListeners.size).toBe(0);
  });

  it('cancels pending stale settle timer when style switches from light to dark', () => {
    const view = render(<SyncHarness style="light" />);
    expect(statusBarRuntime.setStyle).toHaveBeenCalledWith('light');

    // Before settle timer fires, splash finishes and style switches to 'dark'.
    act(() => {
      vi.advanceTimersByTime(50);
    });
    view.rerender(<SyncHarness style="dark" />);
    expect(statusBarRuntime.setStyle).toHaveBeenLastCalledWith('dark');

    act(() => {
      vi.advanceTimersByTime(ANDROID_STATUS_BAR_SETTLE_MS);
    });
    // Must never revert back to stale 'light'.
    expect(statusBarRuntime.setStyle).toHaveBeenLastCalledWith('dark');
    expect(statusBarRuntime.setStyle.mock.calls.map(([arg]) => arg)).toEqual([
      'light',
      'dark',
      'dark',
    ]);
  });

  it('never calls StatusBar.setStyle or registers listeners on iOS', () => {
    statusBarRuntime.os = 'ios';
    render(<SyncHarness style="dark" />);
    act(() => {
      vi.advanceTimersByTime(ANDROID_STATUS_BAR_SETTLE_MS * 2);
    });
    expect(statusBarRuntime.setStyle).not.toHaveBeenCalled();
    expect(statusBarRuntime.appStateListeners.size).toBe(0);
    expect(statusBarRuntime.appearanceListeners.size).toBe(0);
  });
});
