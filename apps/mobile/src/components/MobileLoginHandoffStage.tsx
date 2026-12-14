import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import {
  Animated,
  Easing,
  Image,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import Svg, { Circle, Path } from 'react-native-svg';

import {
  resolveLoginStage,
  type LoginStageBox,
  type LoginStageLayout,
  type LoginSurfaceLayout,
} from '@/auth/loginSkinLayout';
import {
  LOGIN_HANDOFF_EASING,
  LOGIN_HANDOFF_TIMING,
  loginHandoffMoveMs,
  loginHandoffSloganDelayMs,
} from '@/auth/loginHandoff';
import { useLoginHandoffOptional } from '@/auth/MobileLoginHandoffContext';
import { useLoginFirstLaunchLight } from '@/auth/loginFirstLaunchGate';
import { resolveStartupSplashHandoff } from '@/auth/startupSplashContinuity';
import { ThemeOverrideProvider, useTheme } from '@/theme';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { resolveLoginWindowSurface } from '@/auth/loginGroupPlacement';

const heroAsset = require('../../assets/login/login-hero.webp');
const sloganAsset = require('../../assets/login/login-slogan.png');
const sloganDarkAsset = require('../../assets/login/login-slogan-dark.png');
const wordmarkAsset = require('../../assets/login/login-wordmark.png');
const wordmarkDarkAsset = require('../../assets/login/login-wordmark-dark.png');
const heroPadPortraitAsset = require('../../assets/login/login-hero-pad-portrait.webp');
const heroPadLandscapeAsset = require('../../assets/login/login-hero-pad-landscape.webp');

export function useLoginSurface(): LoginSurfaceLayout {
  const window = useAdaptiveWindow();
  return useMemo(() => resolveLoginWindowSurface(window), [window]);
}

export function useLoginStage(): LoginStageLayout {
  const { width, height } = useWindowDimensions();
  return useMemo(() => resolveLoginStage(width, height), [width, height]);
}

function boxStyle(box: LoginStageBox) {
  return {
    position: 'absolute' as const,
    left: box.x,
    top: box.y,
    width: box.w,
    height: box.h,
  };
}

function SplashSpinner({
  size,
  opacity,
}: {
  size: number;
  opacity: Animated.Value;
}) {
  const { colors } = useTheme();
  const rotation = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(rotation, {
        toValue: 1,
        duration: 1000,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [rotation]);
  const spin = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  });
  return (
    <Animated.View
      style={{ width: size, height: size, opacity, transform: [{ rotate: spin }] }}
    >
      <Svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden>
        <Circle
          cx="32"
          cy="32"
          r="29"
          stroke={colors.login.loadingRingTrack}
          strokeWidth="6"
        />
        <Path
          d="M61 32a29 29 0 0 0-29-29"
          stroke={colors.login.primaryButtonBg}
          strokeWidth="6"
          strokeLinecap="round"
        />
      </Svg>
    </Animated.View>
  );
}

export function MobileLoginHandoffStage(props: {
  children?: ReactNode;
  showBrand?: boolean;
  staticBrand?: boolean;
  keyboardShiftPx?: number;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const firstLaunchGate = useLoginFirstLaunchLight();
  const { mode: systemTheme } = useTheme();
  const handoff = resolveStartupSplashHandoff(firstLaunchGate, systemTheme);
  const themePending = handoff.targetTheme == null;
  if (themePending && !props.staticBrand) return null;
  return (
    <ThemeOverrideProvider mode={handoff.targetTheme}>
      <MobileLoginHandoffStageInner {...props} showBrand={themePending ? false : props.showBrand} />
    </ThemeOverrideProvider>
  );
}

function MobileLoginHandoffStageInner({
  children,
  showBrand = true,
  staticBrand = false,
  keyboardShiftPx = 0,
  testID,
  accessibilityLabel,
}: {
  children?: ReactNode;
  showBrand?: boolean;
  staticBrand?: boolean;
  keyboardShiftPx?: number;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const { colors, mode } = useTheme();
  const stage = useLoginSurface();
  const handoff = useLoginHandoffOptional();
  const phase = staticBrand ? 'done' : (handoff?.state.phase ?? 'done');

  useEffect(() => {
    handoff?.dispatch({ type: 'assets-ready' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const brandProgress = useRef(
    new Animated.Value(phase === 'done' ? 0 : 1),
  ).current;
  const sloganOpacity = useRef(
    new Animated.Value(phase === 'done' ? 1 : 0),
  ).current;
  const spinnerOpacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (phase === 'handoff') {
      const moveMs = loginHandoffMoveMs(stage.mode);
      Animated.timing(spinnerOpacity, {
        toValue: 0,
        duration: LOGIN_HANDOFF_TIMING.spinnerFadeMs,
        useNativeDriver: true,
      }).start();
      Animated.sequence([
        Animated.delay(LOGIN_HANDOFF_TIMING.brandMoveDelayMs),
        Animated.timing(brandProgress, {
          toValue: 0,
          duration: moveMs,
          easing: Easing.bezier(
            LOGIN_HANDOFF_EASING.brandMove[0],
            LOGIN_HANDOFF_EASING.brandMove[1],
            LOGIN_HANDOFF_EASING.brandMove[2],
            LOGIN_HANDOFF_EASING.brandMove[3],
          ),
          useNativeDriver: true,
        }),
      ]).start();
      Animated.sequence([
        Animated.delay(loginHandoffSloganDelayMs(stage.mode)),
        Animated.timing(sloganOpacity, {
          toValue: 1,
          duration: LOGIN_HANDOFF_TIMING.sloganInMs,
          easing: Easing.bezier(
            LOGIN_HANDOFF_EASING.sloganIn[0],
            LOGIN_HANDOFF_EASING.sloganIn[1],
            LOGIN_HANDOFF_EASING.sloganIn[2],
            LOGIN_HANDOFF_EASING.sloganIn[3],
          ),
          useNativeDriver: true,
        }),
      ]).start();
      return;
    }
    if (phase === 'done') {
      brandProgress.setValue(0);
      sloganOpacity.setValue(1);
      spinnerOpacity.setValue(0);
      return;
    }
    brandProgress.setValue(1);
    sloganOpacity.setValue(0);
    spinnerOpacity.setValue(1);
  }, [phase, stage.mode, brandProgress, sloganOpacity, spinnerOpacity]);

  const brandTranslate = brandProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, stage.splashOffset],
  });

  const heroSource =
    stage.mode === 'pad-portrait'
      ? heroPadPortraitAsset
      : (stage.mode === 'pad-landscape' || stage.mode === 'compact-wide')
        ? heroPadLandscapeAsset
        : heroAsset;
  const wordmarkSource = mode === 'dark' ? wordmarkDarkAsset : wordmarkAsset;
  const sloganSource = mode === 'dark' ? sloganDarkAsset : sloganAsset;

  return (
    <View
      accessibilityLabel={accessibilityLabel}
      style={[styles.root, { backgroundColor: colors.login.bgBase }]}
      testID={testID}
    >
      {Platform.OS === 'android' ? (
        <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
      ) : null}
      {showBrand ? (
        <View
          pointerEvents="none"
          style={[
            styles.stage,
            {
              left: stage.offsetX,
              top: stage.offsetY,
              width: stage.stageWidth,
              height: stage.stageHeight,
              transform: [
                { translateY: -keyboardShiftPx },
                { scale: stage.scale },
              ],
            },
          ]}
        >
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              { transform: [{ translateY: brandTranslate }] },
            ]}
          >
            <Image
              accessibilityIgnoresInvertColors
              resizeMode="contain"
              source={heroSource}
              style={boxStyle(stage.cindy)}
            />
            <Image
              accessibilityIgnoresInvertColors
              resizeMode="contain"
              source={wordmarkSource}
              style={boxStyle(stage.word)}
            />
          </Animated.View>
          <Animated.View
            style={[boxStyle(stage.slogan), { opacity: sloganOpacity }]}
          >
            <Image
              accessibilityIgnoresInvertColors
              resizeMode="contain"
              source={sloganSource}
              style={styles.sloganImage}
            />
          </Animated.View>
          {handoff != null && phase !== 'done' ? (
            <View
              style={{
                position: 'absolute',
                left: stage.spinner.x,
                top: stage.spinner.y,
              }}
            >
              <SplashSpinner size={stage.spinner.size} opacity={spinnerOpacity} />
            </View>
          ) : null}
        </View>
      ) : null}
      {children != null ? <View collapsable={false} style={[StyleSheet.absoluteFill, { zIndex: 1 }]}>{children}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    overflow: 'hidden',
  },
  sloganImage: {
    height: '100%',
    width: '100%',
  },
  stage: {
    position: 'absolute',
    transformOrigin: 'top left',
  },
});
