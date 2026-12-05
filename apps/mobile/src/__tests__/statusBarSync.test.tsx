// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const statusBarRuntime = vi.hoisted(() => ({
  os: 'android' as 'android' | 'ios' | 'web',
  currentAppState: 'active' as 'active' | 'background' | 'inactive',
  appStateListeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
  appearanceListeners: new Set<(prefs: { colorScheme: 'light' | 'dark' | null }) => void>(),
  setStyle: vi.fn(),
  mode: 'dark' as 'light' | 'dark',
  firstLaunchGate: 'passthrough' as 'pending' | 'passthrough' | 'light',
  splashState: {
    releaseSplash: vi.fn(),
    splashActive: true,
    nativeBridgeActive: false,
    splashStatusBarStyle: null as 'light' | 'dark' | null,
  },
  screenProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('expo-status-bar', () => ({
  StatusBar: Object.assign(({ style }: { style?: string }) => <div data-testid="expo-status-bar" data-style={style} />, {
    setStyle: statusBarRuntime.setStyle,
  }),
}));

vi.mock('react-native-screens', () => ({
  ScreenContainer: ({ children, pointerEvents }: { children?: React.ReactNode; pointerEvents?: string }) => (
    <div data-testid="rns-screen-container" data-pointer-events={pointerEvents}>
      {children}
    </div>
  ),
  Screen: (props: Record<string, unknown>) => {
    statusBarRuntime.screenProps.push(props);
    return (
      <div
        data-testid="rns-screen"
        data-activity-state={String(props.activityState)}
        data-status-bar-style={String(props.statusBarStyle)}
      />
    );
  },
}));

vi.mock('@/theme', () => ({
  useTheme: () => ({ mode: statusBarRuntime.mode }),
}));

vi.mock('@/auth/loginFirstLaunchGate', () => ({
  useLoginFirstLaunchLight: () => statusBarRuntime.firstLaunchGate,
}));

vi.mock('@/components/StartupSplashOverlay', () => ({
  useStartupSplash: () => statusBarRuntime.splashState,
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return statusBarRuntime.os;
    },
  },
  StyleSheet: {
    create: <T,>(styles: T): T => styles,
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
import { StartupSplashStatusBarBridge } from '@/components/StartupSplashStatusBarBridge';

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

/*
 * 测试价值
 * - 生产入口与可观察结果：渲染真实 StartupSplashStatusBarBridge，验证 iOS 启动闸门期（NavigationGate 挂载前）
 *   通过 react-native-screens 的 ScreenContainer/Screen VC 通道应用企业启动图状态栏样式，阻断态切回模式默认样式，
 *   释放后卸载；且绝不调用 expo-status-bar 全局 API。
 * - Bug／规则依据：PR #15452 review P2（iOS 启动闸门期间应用企业状态栏配置）及 UIViewControllerBasedStatusBarAppearance=YES 约束。
 * - 现有覆盖缺口：此前仅测试纯函数 resolveStatusBarStyle 与 Android hook，未覆盖启动期桥接组件的 iOS VC 通道与释放/阻断流转。
 * - 最小失败输入：iOS 深色模式下企业启动图配置 statusBarStyle='dark'，在 NavigationGate 挂载前渲染 StartupSplashStatusBarBridge。
 * - tier：unit；进程内 jsdom 组件挂载，无原生模拟器依赖。
 */
describe('StartupSplashStatusBarBridge', () => {
  beforeEach(() => {
    statusBarRuntime.os = 'ios';
    statusBarRuntime.mode = 'dark';
    statusBarRuntime.firstLaunchGate = 'passthrough';
    statusBarRuntime.setStyle.mockReset();
    statusBarRuntime.screenProps = [];
    statusBarRuntime.splashState = {
      releaseSplash: vi.fn(),
      splashActive: true,
      nativeBridgeActive: false,
      splashStatusBarStyle: 'dark',
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('applies enterprise splash statusBarStyle on iOS via VC-based Screen during startup gates and unmounts on release', () => {
    const view = render(<StartupSplashStatusBarBridge />);
    const screen = view.getByTestId('rns-screen');
    expect(screen.getAttribute('data-activity-state')).toBe('2');
    expect(screen.getAttribute('data-status-bar-style')).toBe('dark');
    expect(view.queryByTestId('expo-status-bar')).toBeNull();
    expect(statusBarRuntime.setStyle).not.toHaveBeenCalled();

    // Blocked gate (endpoint error / forced update) hides splash: switch VC screen style back to mode default.
    statusBarRuntime.splashState = {
      ...statusBarRuntime.splashState,
      splashActive: false,
    };
    view.rerender(<StartupSplashStatusBarBridge blocked />);
    expect(view.getByTestId('rns-screen').getAttribute('data-status-bar-style')).toBe('light');

    // Once splash is released (NavigationGate takes over), bridge unmounts cleanly.
    statusBarRuntime.splashState = {
      ...statusBarRuntime.splashState,
      splashActive: false,
      splashStatusBarStyle: null,
    };
    view.rerender(<StartupSplashStatusBarBridge blocked={false} />);
    expect(view.queryByTestId('rns-screen-container')).toBeNull();
  });

  it('stays unmounted on iOS when no enterprise custom splash is active', () => {
    statusBarRuntime.splashState = {
      ...statusBarRuntime.splashState,
      splashStatusBarStyle: null,
    };
    const view = render(<StartupSplashStatusBarBridge />);
    expect(view.queryByTestId('rns-screen-container')).toBeNull();
    expect(view.queryByTestId('expo-status-bar')).toBeNull();
  });

  it('keeps Android native bridge white icons priority until native bridge clears', () => {
    statusBarRuntime.os = 'android';
    statusBarRuntime.splashState = {
      ...statusBarRuntime.splashState,
      splashActive: true,
      nativeBridgeActive: true,
      splashStatusBarStyle: 'dark',
    };
    const view = render(<StartupSplashStatusBarBridge />);
    expect(view.getByTestId('expo-status-bar').getAttribute('data-style')).toBe('light');
    expect(view.queryByTestId('rns-screen-container')).toBeNull();

    statusBarRuntime.splashState = {
      ...statusBarRuntime.splashState,
      nativeBridgeActive: false,
    };
    view.rerender(<StartupSplashStatusBarBridge />);
    expect(view.getByTestId('expo-status-bar').getAttribute('data-style')).toBe('dark');
  });
});
