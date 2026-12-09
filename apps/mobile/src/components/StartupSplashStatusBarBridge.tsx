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
