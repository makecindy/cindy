import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { Text } from '@/components/AppText';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, typeScale } from '@/theme/tokens';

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
  return (Array.from(name?.trim() ?? '')[0] ?? '?').toUpperCase();
}

function supportsSaturationBlend(): boolean {
  if (Platform?.OS !== 'android') return true;
  const apiLevel = typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);
  return Number.isFinite(apiLevel) && apiLevel >= 29;
}

export function MobileUserAvatar({
  imageUrl,
  name,
  size = 'regular',
  inset = 0,
  bordered = true,
  transparentSurface = false,
  monochrome = false,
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
  monochrome?: boolean;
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
    if (prev.uri !== normalizedImageUrl) return;
    const networkRecovered = networkStatus === 'available' && prev.networkStatus !== 'available';
    const connectionRecovered = retryOnline && !prev.retryOnline;
    if (networkRecovered || connectionRecovered) {
      setLoadState((state) => reduceAvatarLoadEvent(state, { type: 'recovery', allowWhileLoading: true }));
    }
  }, [normalizedImageUrl, networkStatus, retryOnline]);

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

  const useSaturationBlend = monochrome && showImage && supportsSaturationBlend();

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      shouldRasterizeIOS={useSaturationBlend}
      style={[
        styles.avatar,
        bordered && styles.avatarBorder,
        transparentSurface && !showImage && styles.transparentSurface,
        useSaturationBlend && styles.isolatedLayer,
        { height: dimension, width: dimension },
      ]}
      testID={testID}
    >
      {showImage && source ? (
        <>
          <ExpoImage
            key={`${normalizedImageUrl}#${mountKey}`}
            cachePolicy="memory-disk"
            contentFit="cover"
            onError={handleError}
            onLoad={handleLoad}
            recyclingKey={normalizedImageUrl}
            source={source}
            style={[
              styles.image,
              { height: dimension, width: dimension },
              monochrome && !useSaturationBlend && styles.monochromeFallbackImage,
            ]}
            transition={0}
          />
          {useSaturationBlend && (
            <View
              pointerEvents="none"
              style={styles.monochromeDesaturate}
              testID={testID ? `${testID}.monochromeDesaturate` : undefined}
            />
          )}
          {monochrome && (
            <View
              pointerEvents="none"
              style={styles.monochromePhotoVeil}
              testID={testID ? `${testID}.monochromeVeil` : undefined}
            />
          )}
        </>
      ) : (
        <>
          {monochrome && (
            <View
              pointerEvents="none"
              style={styles.monochromeMonogramVeil}
              testID={testID ? `${testID}.monochromeVeil` : undefined}
            />
          )}
          <Text
            style={[
              { large: styles.initialLarge, regular: styles.initialRegular, compact: styles.initialCompact }[size],
              monochrome && styles.monochromeInitial,
            ]}
          >
            {mobileUserAvatarInitial(name)}
          </Text>
        </>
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
    isolatedLayer: {
      isolation: 'isolate',
    },
    transparentSurface: {
      backgroundColor: 'transparent',
    },
    monochromeDesaturate: {
      backgroundColor: colors.avatarMonochromeDesaturate,
      bottom: 0,
      left: 0,
      mixBlendMode: 'saturation',
      position: 'absolute',
      right: 0,
      top: 0,
    },
    monochromePhotoVeil: {
      backgroundColor: colors.avatarMonochromePhotoVeil,
      bottom: 0,
      left: 0,
      position: 'absolute',
      right: 0,
      top: 0,
    },
    monochromeMonogramVeil: {
      backgroundColor: colors.avatarMonochromeMonogramVeil,
      bottom: 0,
      left: 0,
      position: 'absolute',
      right: 0,
      top: 0,
    },
    monochromeFallbackImage: {
      opacity: 0.48,
    },
    monochromeInitial: {
      color: colors.textPlaceholder,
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
