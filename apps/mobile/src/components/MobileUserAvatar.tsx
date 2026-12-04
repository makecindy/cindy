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
  const [loadState, setLoadState] = useState<{
    uri: string | null;
    failed: boolean;
    retryCount: number;
    mountKey: number;
  }>({ uri: normalizedImageUrl, failed: false, retryCount: 0, mountKey: 0 });
  const networkStatus = useLocalNetworkStatus();
  const prevNetworkStatusRef = useRef(networkStatus);
  const prevRetryOnlineRef = useRef(retryOnline);
  const currentUriRef = useRef(normalizedImageUrl);
  currentUriRef.current = normalizedImageUrl;

  const isCurrentUri = loadState.uri === normalizedImageUrl;
  const isFailed = normalizedImageUrl !== null && isCurrentUri && loadState.failed;
  const retryCount = isCurrentUri ? loadState.retryCount : 0;
  const mountKey = isCurrentUri ? loadState.mountKey : 0;
  const showImage = normalizedImageUrl !== null && !isFailed;
  const source = useMemo(
    () => (normalizedImageUrl ? { uri: normalizedImageUrl } : null),
    [normalizedImageUrl],
  );

  useEffect(() => {
    setLoadState((prev) =>
      prev.uri === normalizedImageUrl && !prev.failed && prev.retryCount === 0 && prev.mountKey === 0
        ? prev
        : { uri: normalizedImageUrl, failed: false, retryCount: 0, mountKey: 0 },
    );
  }, [normalizedImageUrl]);

  useEffect(() => {
    onPhotoVisibleChange?.(showImage);
  }, [onPhotoVisibleChange, showImage]);

  const scheduleRecoveryRetry = useCallback(() => {
    setLoadState((prev) => {
      const uri = currentUriRef.current;
      if (!uri || prev.uri !== uri || !prev.failed || prev.retryCount >= MAX_AUTO_RETRIES) {
        return prev;
      }
      return { uri, failed: false, retryCount: prev.retryCount + 1, mountKey: prev.mountKey + 1 };
    });
  }, []);

  useEffect(() => {
    const prev = prevNetworkStatusRef.current;
    prevNetworkStatusRef.current = networkStatus;
    if (isFailed && networkStatus === 'available' && prev !== 'available') {
      scheduleRecoveryRetry();
    }
  }, [isFailed, networkStatus, scheduleRecoveryRetry]);

  useEffect(() => {
    const prev = prevRetryOnlineRef.current;
    prevRetryOnlineRef.current = retryOnline;
    if (isFailed && retryOnline && !prev) {
      scheduleRecoveryRetry();
    }
  }, [isFailed, retryOnline, scheduleRecoveryRetry]);

  // Only subscribe to AppState while a photo is actually in error fallback so idle avatars hold zero listeners.
  useEffect(() => {
    if (!isFailed || !normalizedImageUrl || retryCount >= MAX_AUTO_RETRIES) return undefined;
    const subscription = AppState?.addEventListener?.('change', (nextState) => {
      if (nextState === 'active') {
        scheduleRecoveryRetry();
      }
    });
    return () => {
      subscription?.remove?.();
    };
  }, [isFailed, normalizedImageUrl, retryCount, scheduleRecoveryRetry]);

  const handleLoad = useCallback(() => {
    const uri = currentUriRef.current;
    setLoadState((prev) =>
      prev.uri === uri && !prev.failed && prev.retryCount === 0
        ? prev
        : { uri, failed: false, retryCount: 0, mountKey: prev.uri === uri ? prev.mountKey : 0 },
    );
  }, []);

  const handleError = useCallback(() => {
    const uri = currentUriRef.current;
    if (!uri) return;
    setLoadState((prev) => ({
      uri,
      failed: true,
      retryCount: prev.uri === uri ? prev.retryCount : 0,
      mountKey: prev.uri === uri ? prev.mountKey : 0,
    }));
  }, []);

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
