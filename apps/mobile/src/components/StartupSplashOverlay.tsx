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

/** splash 释放后的淡出时长(ms):盖住底下首屏首帧的绘制间隙,避免红→白闪帧 */
const SPLASH_FADE_OUT_MS = 220;
/** 启用企业定制启动图时的克制最短展示时长(ms)，避免冷启动一闪而过。 */
const ORG_SPLASH_MIN_DISPLAY_MS = 850;
const nativeSplashHeroAsset = require('../../assets/login/login-hero.png');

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
    // 兼容极简测试环境
  }
  return { isTablet: false, isLandscape: false };
}

type StartupSplashContextValue = {
  /** 启动链最后一道门通过后调用:淡出并卸载常驻 splash(幂等,可重复调用) */
  releaseSplash: () => void;
  /** splash 是否仍完整盖在业务树之上(淡出开始即为 false),供状态栏样式等联动 */
  splashActive: boolean;
  /** Android 原生红底过渡层是否仍在覆盖屏幕（未淡出完毕前状态栏需保持浅色图标） */
  nativeBridgeActive: boolean;
  /** 企业定制启动图激活时的状态栏图标样式；默认 Cindy 启动页为 null。 */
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

/**
 * 启动 splash 常驻覆盖层。
 *
 * 启动闸门链(端点清单 → canary 渠道 → OTA 热更门 → auth 恢复)此前每一关各自渲染
 * 一个独立的 splash 实例,关与关交接时整棵子树 unmount/remount:导航器挂载空档会
 * 露出 surface 底色、splash 图片资源重新解码,肉眼可见"红→白→红"闪帧。改为在根部
 * 常驻同一个 splash 实例压在业务树之上,所有闸门期间保持挂载不动,最后一道门通过后
 * 整体淡出卸载,从结构上消除全部接缝。
 *
 * - `hidden`:启动被阻断(如端点清单拉取失败)需要露出底下错误屏时置 true;
 *   重试回到 pending 时自动恢复显示(release 之前覆盖层只是条件不渲染,状态不销毁)。
 * - 淡出是一次性 opacity 动画(非常驻循环),符合 compositor-only 动效要求。
 */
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

  // Android JS 首帧复刻原生红底 + hero。首启门决议后只淡出这一层，
  // 露出已选定正确主题的 MobileLoginHandoffStage；iOS 不挂该层，行为不变。
  useEffect(() => {
    if (!nativeBridgeMounted) return;
    // 首启主题未决时，阻断操作已可用；重试/撤回恢复仍需原生复刻层兜底。
    if (handoff.showNativeBridge) return;
    // 主题确定后，阻断屏隐藏时动画 View 会卸载，取消回调不会 finished。
    // 直接收尾；重试恢复展示已选定主题的 JS splash，不重放红底。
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

  // 即使 auth 很快完成，也要等原生复刻层交接完再释放整个覆盖层；
  // 启用企业定制启动图时保留克制最短展示时长，避免冷启动一闪而过。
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
    // 已获准释放的覆盖层若在淡出中被隐藏，同样不能再等取消的动画回调。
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
    // 业务树里带 elevation 的 Android 视图不允许爬到覆盖层之上
    elevation: 1000,
    zIndex: 1000,
  },
  nativeBridge: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  nativeBridgeHero: {
    // Expo Android 资源生成器把 imageWidth contain 到同宽方框，再居中放入
    // 288×288 drawable；这里保持同一 128×128 视口，避免 native → JS 缩放跳变。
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
