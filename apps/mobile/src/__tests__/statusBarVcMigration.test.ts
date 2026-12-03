import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 移动端状态栏平台通道源码合同测试（PR #1129 + Android 浅色状态栏修复）。
 *
 * 背景：
 * 1. Info.plist 的 UIViewControllerBasedStatusBarAppearance=YES 后
 *    （见 nativeAppConfig.test.ts 的对应断言），RN StatusBar 的样式/隐藏调用在
 *    iOS 上失效并触发 RCTLogError；因此组件式 <StatusBar> 必须严格锁在 Android 分支内。
 * 2. react-native-screens 的 ScreenWindowTraits 在 Android 上只要有任一屏设置过
 *    statusBarHidden（如远程桌面/复古皮肤预览），就会全局置位 didSetStatusBarAppearance，
 *    之后每次切页都会调用 setStyle 并对未传 statusBarStyle 的屏回退成默认 "light"（白字）。
 *    因此 _layout.tsx 与 login.tsx 必须同时为 iOS 与 Android 传入 statusBarStyle，
 *    Android 并辅以 useAndroidStatusBarSync 覆盖回前台/主题切换后的窗口外观重置。
 */
const read = (relativePath: string) =>
  readFileSync(resolve(process.cwd(), relativePath), 'utf8');

describe('status bar VC-based migration source contracts', () => {
  it('_layout.tsx: iOS 与 Android 共享 Stack screenOptions statusBarStyle，组件式 StatusBar 与重同步仅锁在 Android', () => {
    const source = read('app/_layout.tsx');
    // Android-only 组件式 StatusBar（覆盖启动闸门与 Modal extraWindows，iOS 禁止挂载）
    expect(source).toContain("{Platform.OS === 'android' ? (");
    expect(source).toContain('<StatusBar style={statusBarStyle} />');
    // iOS 与 Android 共用 RNS statusBarStyle 通道（防止 ScreenWindowTraits 回退成默认 light 白字）
    expect(source).toContain("...(Platform.OS === 'ios' || Platform.OS === 'android'");
    expect(source).toContain('? { statusBarStyle }');
    // 统一经 resolveStatusBarStyle 计算，并通过 useAndroidStatusBarSync 处理回前台/主题重置
    expect(source).toContain('const statusBarStyle = resolveStatusBarStyle({');
    expect(source).toContain('useAndroidStatusBarSync(statusBarStyle);');
  });

  it('MobileLoginHandoffStage.tsx: 组件式 StatusBar 必须锁在 Android 分支内', () => {
    const source = read('src/components/MobileLoginHandoffStage.tsx');
    expect(source).toContain("{Platform.OS === 'android' ? (");
    expect(source).toContain(
      "<StatusBar style={mode === 'dark' ? 'light' : 'dark'} />",
    );
    // iOS 不得无守卫挂载 expo-status-bar 组件(会触发 RCTLogError):
    // 每个 <StatusBar 出现点都要能配对到 android 守卫。
    const statusBarUses = source.match(/<StatusBar /g) ?? [];
    const androidGuards =
      source.match(/Platform\.OS === 'android' \? \(\s*<StatusBar /g) ?? [];
    expect(statusBarUses.length).toBeGreaterThan(0);
    expect(androidGuards.length).toBe(statusBarUses.length);
  });

  it('ImageLightbox.tsx: iOS 走宿主屏 statusBarHidden option,Android 保留 Modal 内 StatusBar hidden', () => {
    const source = read('src/session/ImageLightbox.tsx');
    // iOS:经 navigation.setOptions 走 VC-based 通道,卸载时恢复
    expect(source).toContain("if (Platform.OS !== 'ios') return;");
    expect(source).toContain(
      'navigation.setOptions({ statusBarHidden: true });',
    );
    expect(source).toContain(
      'navigation.setOptions({ statusBarHidden: false });',
    );
    // Android:组件式 hidden 保持老链路,且必须锁在 android 守卫内
    expect(source).toContain(
      "{Platform.OS === 'android' ? <StatusBar hidden /> : null}",
    );
  });

  it('login.tsx: 登录屏按舞台有效主题为 iOS 与 Android 设置 statusBarStyle screen option', () => {
    const source = read('app/(auth)/login.tsx');
    // 首启亮色门可强制舞台为 light(系统可能是 dark):样式必须跟舞台而非系统
    expect(source).toContain(
      'resolveStartupSplashHandoff(firstLaunchGate, systemTheme).targetTheme',
    );
    expect(source).toContain("{Platform.OS === 'ios' || Platform.OS === 'android' ? (");
    expect(source).toContain(
      "statusBarStyle: stageTheme === 'dark' ? 'light' : 'dark',",
    );
  });
});

// guard: DESIGN dual-mode delivery crosses the native router provider and stack surfaces.
it('wraps the native stack with the mode-aware navigation theme provider', () => {
    const layout = readFileSync(resolve(process.cwd(), 'app/_layout.tsx'), 'utf8');

    expect(layout).toContain("mode === 'dark' ? NavigationDarkTheme : NavigationLightTheme");
    expect(layout).toContain('<NavigationThemeProvider value={navigationTheme}>');
    expect(layout).toContain('contentStyle: { backgroundColor: colors.surface }');
  });
