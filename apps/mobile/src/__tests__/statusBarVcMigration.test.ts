import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relativePath: string) =>
  readFileSync(resolve(process.cwd(), relativePath), 'utf8');

describe('status bar VC-based migration source contracts', () => {
  it('_layout.tsx: iOS 与 Android 共享 Stack screenOptions statusBarStyle，组件式 StatusBar 与重同步仅锁在 Android', () => {
    const source = read('app/_layout.tsx');
    expect(source).toContain("{Platform.OS === 'android' ? (");
    expect(source).toContain('<StatusBar style={statusBarStyle} />');
    expect(source).toContain("...(Platform.OS === 'ios' || Platform.OS === 'android'");
    expect(source).toContain('? { statusBarStyle }');
    expect(source).toContain('const statusBarStyle = resolveStatusBarStyle({');
    expect(source).toContain('useAndroidStatusBarSync(statusBarStyle);');
  });

  it('MobileLoginHandoffStage.tsx: 组件式 StatusBar 必须锁在 Android 分支内', () => {
    const source = read('src/components/MobileLoginHandoffStage.tsx');
    expect(source).toContain("{Platform.OS === 'android' ? (");
    expect(source).toContain(
      "<StatusBar style={mode === 'dark' ? 'light' : 'dark'} />",
    );
    const statusBarUses = source.match(/<StatusBar /g) ?? [];
    const androidGuards =
      source.match(/Platform\.OS === 'android' \? \(\s*<StatusBar /g) ?? [];
    expect(statusBarUses.length).toBeGreaterThan(0);
    expect(androidGuards.length).toBe(statusBarUses.length);
  });

  it('ImageLightbox.tsx: iOS 走宿主屏 statusBarHidden option,Android 保留 Modal 内 StatusBar hidden', () => {
    const source = read('src/session/ImageLightbox.tsx');
    expect(source).toContain('const reportZoom = embedded?.onZoomChange;');
    expect(source).toContain("if (Platform.OS !== 'ios' || reportZoom) return;");
    expect(source).toContain(
      'navigation.setOptions({ statusBarHidden: true });',
    );
    expect(source).toContain(
      'navigation.setOptions({ statusBarHidden: false });',
    );
    expect(source).toContain(
      "{Platform.OS === 'android' ? <StatusBar hidden /> : null}",
    );
  });

  it('login.tsx: 登录屏按舞台有效主题为 iOS 与 Android 设置 statusBarStyle screen option', () => {
    const source = read('app/(auth)/login.tsx');
    expect(source).toContain(
      'resolveStartupSplashHandoff(firstLaunchGate, systemTheme).targetTheme',
    );
    expect(source).toContain("{Platform.OS === 'ios' || Platform.OS === 'android' ? (");
    expect(source).toContain(
      "statusBarStyle: stageTheme === 'dark' ? 'light' : 'dark',",
    );
  });
});

it('wraps the native stack with the mode-aware navigation theme provider', () => {
    const layout = readFileSync(resolve(process.cwd(), 'app/_layout.tsx'), 'utf8');

    expect(layout).toContain("mode === 'dark' ? NavigationDarkTheme : NavigationLightTheme");
    expect(layout).toContain('<NavigationThemeProvider value={navigationTheme}>');
    expect(layout).toContain('contentStyle: { backgroundColor: colors.surface }');
  });
