import { StatusBar } from 'expo-status-bar';
import { Platform, StyleSheet } from 'react-native';
import { Screen, ScreenContainer } from 'react-native-screens';
import { useLoginFirstLaunchLight } from '@/auth/loginFirstLaunchGate';
import { resolveStartupSplashHandoff } from '@/auth/startupSplashContinuity';
import { useStartupSplash } from '@/components/StartupSplashOverlay';
import { useTheme } from '@/theme';
import {
  resolveStatusBarStyle,
  useAndroidStatusBarSync,
  type ResolvedStatusBarStyle,
} from '@/theme/statusBarSync';

function AndroidStartupSplashStatusBarSync({ style }: { style: ResolvedStatusBarStyle }) {
  useAndroidStatusBarSync(style);
  return Platform.OS === 'android' ? <StatusBar style={style} /> : null;
}

/**
 * 启动期状态栏同步桥（常驻在 StartupSplashOverlay 内）：
 * - 端点清单、更新通道、OTA 与认证初始化闸门期间 NavigationGate 尚未挂载，
 *   企业启动图一旦露面就需要立即按配置应用状态栏图标样式；
 * - Android 经 `expo-status-bar` + `useAndroidStatusBarSync` 同步，并保持原生红底过渡层优先级；
 * - iOS 在 `UIViewControllerBasedStatusBarAppearance=YES` 下挂载零尺寸、不可点击的
 *   `react-native-screens` `ScreenContainer`/`Screen` 作为启动期 VC 代理（不触碰禁用的全局 API）；
 *   若启动被端点错误或强更阻断隐藏启动图，同步切回 `mode` 对应的状态栏样式以触发 UIKit 刷新；
 *   启动图释放后（`NavigationGate` 已挂载并接管 `rootViewController` 的 `lastObject`）立即卸载。
 */
export function StartupSplashStatusBarBridge({ blocked = false }: { blocked?: boolean }) {
  const { mode } = useTheme();
  const { splashActive, nativeBridgeActive, splashStatusBarStyle } = useStartupSplash();
  const firstLaunchGate = useLoginFirstLaunchLight();

  if (Platform.OS === 'android') {
    if (!splashActive) return null;
    const splashHandoff = resolveStartupSplashHandoff(firstLaunchGate, mode);
    const stageTheme = splashHandoff.targetTheme ?? mode;
    const style = resolveStatusBarStyle({
      platform: Platform.OS,
      mode,
      splashActive: true,
      showNativeBridge: splashHandoff.showNativeBridge || nativeBridgeActive,
      stageTheme,
      inAuthGroup: false,
      customSplashStatusBarStyle: splashStatusBarStyle,
    });
    return <AndroidStartupSplashStatusBarSync style={style} />;
  }

  if (Platform.OS === 'ios') {
    // 仅在企业启动图激活且未释放期间挂载 VC 桥；默认启动页无需额外容器。
    if (!splashStatusBarStyle || (!splashActive && !blocked)) return null;
    const splashHandoff = resolveStartupSplashHandoff(firstLaunchGate, mode);
    const stageTheme = splashHandoff.targetTheme ?? mode;
    const style = splashActive
      ? resolveStatusBarStyle({
          platform: Platform.OS,
          mode,
          splashActive: true,
          showNativeBridge: false,
          stageTheme,
          inAuthGroup: false,
          customSplashStatusBarStyle: splashStatusBarStyle,
        })
      : mode === 'dark'
        ? 'light'
        : 'dark';
    return (
      <ScreenContainer pointerEvents="none" style={styles.iosBridge}>
        <Screen
          activityState={2}
          enabled
          pointerEvents="none"
          statusBarStyle={style}
          style={styles.iosBridge}
        />
      </ScreenContainer>
    );
  }

  return null;
}

const styles = StyleSheet.create({
  iosBridge: {
    height: 0,
    position: 'absolute',
    width: 0,
  },
});
