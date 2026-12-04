import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { Text } from '@/components/AppText';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, typeScale } from '@/theme/tokens';

/**
 * 账号头像(设置页头部、左侧抽屉、账号切换列表、首页顶栏共用)。
 * - 有图:圆形裁切,使用 expo-image (memory-disk 持久化磁盘缓存),避免 RN Image 在
 *   WillResignActive / 内存警告清缓存或冷启动瞬断后永久空白;加载失败时回退首字母,
 *   并在网络/连接/前台恢复时有限重试;
 * - 无图或加载失败:取名称首字母(大写),同一套字重 600 + textPrimary,只随尺寸换字号档;
 * - 设置页头部 56、抽屉 / 列表行 / iOS 顶栏 44、Android 顶栏 32。
 * 浮起面按规范带 1px 描边,不靠 surfaceElevated 的色差分层。
 */
export type MobileUserAvatarSize = 'large' | 'regular' | 'compact';

export const AVATAR_DIMENSION: Record<MobileUserAvatarSize, number> = {
  large: 56,
  regular: iconSize.hero,
  compact: iconSize.display,
};

const MAX_AUTO_RETRIES = 2;

type AvatarLoadPhase = 'idle' | 'loading' | 'loaded' | 'failed';

interface AvatarLoadState {
  uri: string | null;
  phase: AvatarLoadPhase;
  retryCount: number;
  mountKey: number;
  /** True when a network/connection recovery edge arrived while the current load attempt was still in flight. */
  recoveryPending: boolean;
}

type AvatarLoadEvent =
  | { type: 'load'; uri: string; mountKey: number }
  | { type: 'error'; uri: string; mountKey: number }
  | { type: 'recovery'; allowWhileLoading: boolean };

function createAvatarLoadState(uri: string | null, mountKey: number): AvatarLoadState {
  return {
    uri,
    phase: uri ? 'loading' : 'idle',
    retryCount: 0,
    mountKey,
    recoveryPending: false,
  };
}

function reduceAvatarLoadEvent(state: AvatarLoadState, event: AvatarLoadEvent): AvatarLoadState {
  if (event.type === 'recovery') {
    if (!state.uri || state.retryCount >= MAX_AUTO_RETRIES) return state;
    if (state.phase === 'failed') {
      return {
        uri: state.uri,
        phase: 'loading',
        retryCount: state.retryCount + 1,
        mountKey: state.mountKey + 1,
        recoveryPending: false,
      };
    }
    if (event.allowWhileLoading && state.phase === 'loading' && !state.recoveryPending) {
      return { ...state, recoveryPending: true };
    }
    return state;
  }

  // Ignore callbacks from superseded URLs, previous retry generations, or already-unmounted failed views.
  if (
    state.uri !== event.uri
    || state.mountKey !== event.mountKey
    || state.phase === 'idle'
    || state.phase === 'failed'
  ) {
    return state;
  }

  if (event.type === 'load') {
    if (state.phase === 'loaded' && state.retryCount === 0 && !state.recoveryPending) {
      return state;
    }
    return {
      uri: state.uri,
      phase: 'loaded',
      retryCount: 0,
      mountKey: state.mountKey,
      recoveryPending: false,
    };
  }

  if (state.phase === 'loading' && state.recoveryPending && state.retryCount < MAX_AUTO_RETRIES) {
    return {
      uri: state.uri,
      phase: 'loading',
      retryCount: state.retryCount + 1,
      mountKey: state.mountKey + 1,
      recoveryPending: false,
    };
  }

  return {
    uri: state.uri,
    phase: 'failed',
    retryCount: state.retryCount,
    mountKey: state.mountKey,
    recoveryPending: false,
  };
}

function mobileUserAvatarInitial(name: string | null | undefined): string {
  // Whole code point, so a name starting with an emoji or astral character stays intact.
  return (Array.from(name?.trim() ?? '')[0] ?? '?').toUpperCase();
}

export function MobileUserAvatar({
  imageUrl,
  name,
  size = 'regular',
  inset = 0,
  bordered = true,
  transparentSurface = false,
  dimImage = false,
  retryOnline = false,
  onPhotoVisibleChange,
  testID,
}: {
  imageUrl?: string | null;
  name: string | null | undefined;
  size?: MobileUserAvatarSize;
  inset?: number;
  bordered?: boolean;
  transparentSurface?: boolean;
  dimImage?: boolean;
  /** Rising edge (`false -> true`) triggers a bounded reload after a transient image error. */
  retryOnline?: boolean;
  onPhotoVisibleChange?: (visible: boolean) => void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const dimension = AVATAR_DIMENSION[size] - 2 * inset;
  const normalizedImageUrl = imageUrl?.trim() || null;
  const [loadState, setLoadState] = useState<AvatarLoadState>(() =>
    createAvatarLoadState(normalizedImageUrl, 0),
  );
  let activeState = loadState;
  if (loadState.uri !== normalizedImageUrl) {
    // Monotonically advance mountKey across URL switches (including A -> B -> A) so late callbacks never collide.
    activeState = createAvatarLoadState(normalizedImageUrl, loadState.mountKey + 1);
    setLoadState(activeState);
  }

  const networkStatus = useLocalNetworkStatus();
  const prevSignalsRef = useRef({
    uri: normalizedImageUrl,
    networkStatus,
    retryOnline,
  });

  const isFailed = activeState.uri !== null && activeState.phase === 'failed';
  const retryCount = activeState.retryCount;
  const mountKey = activeState.mountKey;
  const showImage = activeState.uri !== null && !isFailed;
  const source = useMemo(
    () => (normalizedImageUrl ? { uri: normalizedImageUrl } : null),
    [normalizedImageUrl],
  );

  useEffect(() => {
    onPhotoVisibleChange?.(showImage);
  }, [onPhotoVisibleChange, showImage]);

  useEffect(() => {
    const prev = prevSignalsRef.current;
    prevSignalsRef.current = {
      uri: normalizedImageUrl,
      networkStatus,
      retryOnline,
    };
    // A URL switch starts a fresh request under the current connectivity state; do not pre-arm a retry for it.
    if (prev.uri !== normalizedImageUrl) return;
    const networkRecovered = networkStatus === 'available' && prev.networkStatus !== 'available';
    const connectionRecovered = retryOnline && !prev.retryOnline;
    if (networkRecovered || connectionRecovered) {
      setLoadState((state) => reduceAvatarLoadEvent(state, { type: 'recovery', allowWhileLoading: true }));
    }
  }, [normalizedImageUrl, networkStatus, retryOnline]);

  // Only subscribe to AppState while a photo is actually in error fallback so idle avatars hold zero listeners.
  useEffect(() => {
    if (!isFailed || !normalizedImageUrl || retryCount >= MAX_AUTO_RETRIES) return undefined;
    const subscription = AppState?.addEventListener?.('change', (nextState) => {
      if (nextState === 'active') {
        setLoadState((state) => reduceAvatarLoadEvent(state, { type: 'recovery', allowWhileLoading: false }));
      }
    });
    return () => {
      subscription?.remove?.();
    };
  }, [isFailed, normalizedImageUrl, retryCount]);

  const handleLoad = useCallback(() => {
    if (!normalizedImageUrl) return;
    setLoadState((state) => reduceAvatarLoadEvent(state, { type: 'load', uri: normalizedImageUrl, mountKey }));
  }, [mountKey, normalizedImageUrl]);

  const handleError = useCallback(() => {
    if (!normalizedImageUrl) return;
    setLoadState((state) => reduceAvatarLoadEvent(state, { type: 'error', uri: normalizedImageUrl, mountKey }));
  }, [mountKey, normalizedImageUrl]);

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.avatar,
        bordered && styles.avatarBorder,
        transparentSurface && !showImage && styles.transparentSurface,
        { height: dimension, width: dimension },
      ]}
      testID={testID}
    >
      {showImage && source ? (
        <ExpoImage
          key={`${normalizedImageUrl}#${mountKey}`}
          cachePolicy="memory-disk"
          contentFit="cover"
          onError={handleError}
          onLoad={handleLoad}
          recyclingKey={normalizedImageUrl}
          source={source}
          style={[styles.image, { height: dimension, width: dimension }, dimImage && styles.dimImage]}
          transition={0}
        />
      ) : (
        <Text style={{ large: styles.initialLarge, regular: styles.initialRegular, compact: styles.initialCompact }[size]}>
          {mobileUserAvatarInitial(name)}
        </Text>
      )}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    avatar: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.pill,
      flexShrink: 0,
      justifyContent: 'center',
      overflow: 'hidden',
    },
    avatarBorder: {
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    image: {
      borderRadius: radius.pill,
    },
    transparentSurface: {
      backgroundColor: 'transparent',
    },
    dimImage: {
      opacity: 0.72,
    },
    initialLarge: {
      color: colors.textPrimary,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.title,
    },
    initialRegular: {
      color: colors.textPrimary,
      fontSize: typeScale.subtitle,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.subtitle,
    },
    initialCompact: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.bodySmall,
    },
  });
