import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Animated, Dimensions, Image, Platform, StyleSheet, View } from 'react-native';
import { useLoginHandoffOptional } from '@/auth/MobileLoginHandoffContext';
import { useLoginFirstLaunchLight } from '@/auth/loginFirstLaunchGate';
import {
  readActiveMobileOrgSplashSync,
  resolveMobileOrgSplashPresentation,
} from '@/auth/orgSplashCache';
import { resolveStartupSplashHandoff } from '@/auth/startupSplashContinuity';
import { CenteredScreen } from '@/components/CenteredScreen';
import { motionDuration, useTheme } from '@/theme';
import type { ResolvedStatusBarStyle } from '@/theme/statusBarSync';

const SPLASH_FADE_OUT_MS = 220;
const ORG_SPLASH_MIN_DISPLAY_MS = 850;
const nativeSplashHeroAsset = require('../../assets/login/login-hero.webp');

function metricsFromSize(win: { width?: number; height?: number } | null | undefined): {
  isTablet: boolean;
  isLandscape: boolean;
} | null {
  if (win && typeof win.width === 'number' && typeof win.height === 'number') {
    const shortest = Math.min(win.width, win.height);
    return { isTablet: shortest >= 600, isLandscape: win.width > win.height };
  }
  return null;
}

function readViewportMetrics(): { isTablet: boolean; isLandscape: boolean } {
  try {
    const parsed = metricsFromSize(Dimensions?.get?.('window'));
    if (parsed) return parsed;
  } catch {
  }
  return { isTablet: false, isLandscape: false };
}

type StartupSplashContextValue = {
  releaseSplash: () => void;
  splashActive: boolean;
  nativeBridgeActive: boolean;
  splashStatusBarStyle: ResolvedStatusBarStyle | null;
};

const StartupSplashContext = createContext<StartupSplashContextValue>({
  releaseSplash: () => {},
  splashActive: false,
  nativeBridgeActive: false,
  splashStatusBarStyle: null,
});

export function useStartupSplash(): StartupSplashContextValue {
  return useContext(StartupSplashContext);
}

export function StartupSplashOverlay({
  hidden = false,
  children,
}: {
  hidden?: boolean;
  children: ReactNode;
}) {
  const { colors, mode } = useTheme();
  const handoffContext = useLoginHandoffOptional();
  const firstLaunchGate = useLoginFirstLaunchLight();
  const handoff = resolveStartupSplashHandoff(firstLaunchGate, mode);
  const nativeBridgeRequired = Platform.OS === 'android';
  const [nativeBridgeMounted, setNativeBridgeMounted] =
    useState(nativeBridgeRequired);
  const nativeBridgeOpacity = useRef(new Animated.Value(1)).current;
  const [orgSplash] = useState(() => readActiveMobileOrgSplashSync());
  const [customSplashError, setCustomSplashError] = useState(false);
  const [viewportMetrics, setViewportMetrics] = useState(readViewportMetrics);
  useEffect(() => {
    try {
      const subscription = Dimensions?.addEventListener?.(
        'change',
        (change?: { window?: { width?: number; height?: number } }) => {
          const next = metricsFromSize(change?.window) ?? readViewportMetrics();
          setViewportMetrics((prev) => (
            prev.isTablet === next.isTablet && prev.isLandscape === next.isLandscape ? prev : next
          ));
        },
      );
      return () => {
        subscription?.remove?.();
      };
    } catch {
      return undefined;
    }
  }, []);
  const customPresentation = useMemo(
    () => (
      customSplashError
        ? null
        : resolveMobileOrgSplashPresentation(orgSplash, {
            theme: mode,
            isTablet: viewportMetrics.isTablet,
            isLandscape: viewportMetrics.isLandscape,
          })
    ),
    [customSplashError, mode, orgSplash, viewportMetrics.isLandscape, viewportMetrics.isTablet],
  );
  const mountedAtRef = useRef(Date.now());
  const [releaseRequested, setReleaseRequested] = useState(false);
  const [released, setReleased] = useState(false);
  const [mounted, setMounted] = useState(true);
  const opacity = useRef(new Animated.Value(1)).current;
  const releaseSplash = useCallback(() => setReleaseRequested(true), []);

  useEffect(() => {
    if (!nativeBridgeMounted) return;
    if (handoff.showNativeBridge) return;
    if (hidden) {
      nativeBridgeOpacity.setValue(0);
      setNativeBridgeMounted(false);
      return;
    }
    if (handoffContext?.state.reducedMotion) {
      nativeBridgeOpacity.setValue(0);
      setNativeBridgeMounted(false);
      return;
    }
    const animation = Animated.timing(nativeBridgeOpacity, {
      duration: motionDuration.fast,
      toValue: 0,
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished) setNativeBridgeMounted(false);
    });
    return () => animation.stop();
  }, [
    hidden,
    handoff.showNativeBridge,
    handoffContext?.state.reducedMotion,
    nativeBridgeMounted,
    nativeBridgeOpacity,
  ]);

  useEffect(() => {
    if (!customPresentation || hidden || handoffContext?.state.reducedMotion) {
      if (releaseRequested && !nativeBridgeMounted) setReleased(true);
      return;
    }
    if (!releaseRequested || nativeBridgeMounted) return;
    const remaining = Math.max(0, ORG_SPLASH_MIN_DISPLAY_MS - (Date.now() - mountedAtRef.current));
    if (remaining === 0) {
      setReleased(true);
      return;
    }
    const timer = setTimeout(() => setReleased(true), remaining);
    return () => clearTimeout(timer);
  }, [
    customPresentation,
    handoffContext?.state.reducedMotion,
    hidden,
    nativeBridgeMounted,
    releaseRequested,
  ]);

  useEffect(() => {
    if (!released) return;
    if (hidden) {
      opacity.setValue(0);
      setMounted(false);
      return;
    }
    const animation = Animated.timing(opacity, {
      duration: SPLASH_FADE_OUT_MS,
      toValue: 0,
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished) setMounted(false);
    });
    return () => animation.stop();
  }, [hidden, opacity, released]);

  const value = useMemo(
    () => ({
      releaseSplash,
      splashActive: mounted && !released && !hidden,
      nativeBridgeActive: nativeBridgeMounted || handoff.showNativeBridge,
      splashStatusBarStyle: mounted && !released && customPresentation
        ? customPresentation.statusBarStyle
        : null,
    }),
    [
      customPresentation,
      handoff.showNativeBridge,
      hidden,
      mounted,
      nativeBridgeMounted,
      released,
      releaseSplash,
    ],
  );

  return (
    <StartupSplashContext.Provider value={value}>
      {children}
      {mounted && !hidden ? (
        <Animated.View
          pointerEvents={released ? 'none' : 'auto'}
          style={[StyleSheet.absoluteFill, styles.overlay, { opacity }]}
        >
          {customPresentation ? (
            <View
              testID="startup.orgSplash"
              style={[
                StyleSheet.absoluteFill,
                styles.orgSplashContainer,
                { backgroundColor: customPresentation.backgroundColor ?? colors.login.bgBase },
              ]}
            >
              <Image
                accessible={false}
                resizeMode={customPresentation.fitMode === 'contain' ? 'contain' : 'cover'}
                source={{ uri: customPresentation.uri }}
                style={
                  customPresentation.fitMode === 'contain'
                    ? styles.orgSplashContainImage
                    : styles.orgSplashCoverImage
                }
                onError={() => setCustomSplashError(true)}
              />
            </View>
          ) : (
            <CenteredScreen title="Cindy" variant="splash" />
          )}
          {nativeBridgeMounted ? (
            <Animated.View
              pointerEvents="none"
              style={[
                StyleSheet.absoluteFill,
                styles.nativeBridge,
                {
                  backgroundColor: colors.brandSplashBackground,
                  opacity: nativeBridgeOpacity,
                },
              ]}
            >
              <Image
                accessible={false}
                resizeMode="contain"
                source={nativeSplashHeroAsset}
                style={styles.nativeBridgeHero}
              />
            </Animated.View>
          ) : null}
        </Animated.View>
      ) : null}
    </StartupSplashContext.Provider>
  );
}

const styles = StyleSheet.create({
  overlay: {
    elevation: 1000,
    zIndex: 1000,
  },
  nativeBridge: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  nativeBridgeHero: {
    height: 128,
    width: 128,
  },
  orgSplashContainer: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  orgSplashCoverImage: {
    height: '100%',
    width: '100%',
  },
  orgSplashContainImage: {
    height: '82%',
    width: '82%',
  },
});
