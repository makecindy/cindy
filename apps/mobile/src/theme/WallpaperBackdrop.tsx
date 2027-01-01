import { useCallback, useMemo, useRef, useState, type ComponentRef, type ComponentType, type RefObject } from 'react';
import { Image, Platform, StyleSheet, View } from 'react-native';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { useTheme } from './ThemeProvider';
import { androidWallpaperBlurTint, type ThemeMode } from './tokens';
import { defaultWallpaperAppearance, useWallpaper, wallpaperSources, wallpaperVisibility, wallpaperReadingFill, type WallpaperScope, type WallpaperChoice, type WallpaperAppearance } from './wallpaper';

const ANDROID_MAX_STATIC_BLUR_RADIUS = 25;
const ANDROID_STATIC_BLUR_SCALE = 1.25;
const ANDROID_BLUR_INTENSITY_STEP = 5;
const ANDROID_DARK_BLUR_TINT_ALPHA = 0.69;
const ANDROID_LIGHT_BLUR_TINT_ALPHA = 0.78;

export function androidStaticWallpaperBlurRadius(blur: number): number {
  if (!Number.isFinite(blur) || blur <= 0) return 0;
  return Math.min(ANDROID_MAX_STATIC_BLUR_RADIUS, Math.max(1, Math.round(blur * ANDROID_STATIC_BLUR_SCALE)));
}

export function androidStaticWallpaperBlurTintOpacity(blur: number, mode: ThemeMode): number {
  if (!Number.isFinite(blur) || blur <= 0) return 0;
  const normalizedIntensity = Math.min(1, (blur * ANDROID_BLUR_INTENSITY_STEP) / 100);
  const maxAlpha = mode === 'dark' ? ANDROID_DARK_BLUR_TINT_ALPHA : ANDROID_LIGHT_BLUR_TINT_ALPHA;
  return Math.floor(255 * normalizedIntensity * maxAlpha) / 255;
}

function resolveHorizontalContentPosition(
  viewportWidth: number,
  mediaWidth: number,
  left: number,
  focus: number,
): `${number}%` {
  if (viewportWidth > 0 && Number.isFinite(mediaWidth) && mediaWidth > viewportWidth) {
    const ratio = left / (viewportWidth - mediaWidth);
    if (Number.isFinite(ratio)) {
      const clamped = Math.min(100, Math.max(0, ratio * 100));
      return `${Math.round(clamped * 100) / 100}%`;
    }
  }
  const fallback = Number.isFinite(focus) ? Math.min(100, Math.max(0, focus * 100)) : 50;
  return `${Math.round(fallback * 100) / 100}%`;
}

export type WallpaperStatusBarProps = { height: number; fill: string; visibility: number };

function StatusBarBacking({ fill, scene, visibility, StatusBar }: {
  fill: string; scene: RefObject<ComponentRef<typeof View> | null>; visibility: number;
  StatusBar?: ComponentType<WallpaperStatusBarProps>;
}) {
  const { SafeAreaListener } = require('react-native-safe-area-context') as typeof import('react-native-safe-area-context');
  const { insets: windowInsets } = useAdaptiveWindow();
  const [bounds, setBounds] = useState<{ localTop: number; windowY?: number }>({ localTop: 0 });
  const revision = useRef(0);
  const onChange = useCallback(({ insets }: { insets: { top: number } }) => {
    const current = ++revision.current;
    if (Platform.OS !== 'ios' || insets.top === 0) {
      setBounds({ localTop: insets.top });
      return;
    }
    scene.current?.measureInWindow((_x, y) => {
      if (current === revision.current) setBounds({ localTop: insets.top, windowY: y });
    });
  }, [scene]);
  const overlap = bounds.windowY === undefined ? bounds.localTop :
    Math.min(bounds.localTop, Math.max(0, windowInsets.top - bounds.windowY));
  return <SafeAreaListener style={StyleSheet.absoluteFill} onChange={onChange}>
    {overlap > 0 && (StatusBar
      ? <StatusBar height={overlap} fill={fill} visibility={visibility} />
      : <View testID="wallpaper.statusBar" style={{ height: overlap, backgroundColor: fill }} />)}
  </SafeAreaListener>;
}

function Scene({ image, video, aspect, focus, appearance = defaultWallpaperAppearance, StatusBar }: {
  StatusBar?: ComponentType<WallpaperStatusBarProps>;
  image: number | { uri: string }; video?: number | string; aspect: number; focus: number; appearance?: WallpaperAppearance;
}) {
  const { mode, colors } = useTheme();
  const visibility = wallpaperVisibility(appearance.visibility, mode);
  const scene = useRef<ComponentRef<typeof View>>(null);
  const blurTarget = useRef<ComponentRef<typeof View>>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const width = Math.max(size.width, size.height * aspect);
  const height = width / aspect;
  const left = Math.min(0, Math.max(size.width - width, size.width / 2 - width * focus));
  const Motion = video !== undefined ? (require('./WallpaperMotion') as typeof import('./WallpaperMotion')).WallpaperMotion : null;
  const useStaticAndroidImage = Platform.OS === 'android' && (!Motion || video === undefined);
  const staticBlurRadius = useStaticAndroidImage ? androidStaticWallpaperBlurRadius(appearance.blur) : 0;
  const ExpoImage = useStaticAndroidImage
    ? (require('expo-image') as typeof import('expo-image')).Image
    : null;
  const blurModule = useStaticAndroidImage
    ? null
    : (require('expo-blur') as typeof import('expo-blur'));
  const BlurTargetView = blurModule?.BlurTargetView;
  const BlurView = blurModule?.BlurView;
  const staticBlurTintOpacity = useStaticAndroidImage && staticBlurRadius > 0
    ? androidStaticWallpaperBlurTintOpacity(appearance.blur, mode)
    : 0;
  const canRenderStaticAndroidImage =
    useStaticAndroidImage &&
    size.width > 0 &&
    size.height > 0 &&
    Number.isFinite(aspect) &&
    aspect > 0 &&
    Number.isFinite(width) &&
    width > 0 &&
    Number.isFinite(left);
  const contentLeft = canRenderStaticAndroidImage
    ? resolveHorizontalContentPosition(size.width, width, left, focus)
    : null;
  const contentPosition = useMemo(
    () => (contentLeft ? { left: contentLeft, top: '50%' as const } : undefined),
    [contentLeft],
  );
  return <View ref={scene} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
    style={[StyleSheet.absoluteFill, { overflow: 'hidden', backgroundColor: colors.surface }]}
    onLayout={({ nativeEvent: { layout } }) => setSize(previous =>
      previous.width === layout.width && previous.height === layout.height ? previous :
        { width: layout.width, height: layout.height })}>
    {ExpoImage ? (
      <>
        {canRenderStaticAndroidImage && (
          <ExpoImage
            accessible={false}
            allowDownscaling
            blurRadius={staticBlurRadius > 0 ? staticBlurRadius : undefined}
            cachePolicy="memory-disk"
            contentFit="cover"
            contentPosition={contentPosition}
            source={image}
            style={StyleSheet.absoluteFill}
            transition={0}
          />
        )}
        {staticBlurTintOpacity > 0 && (
          <View
            testID="wallpaper.staticBlurTint"
            style={[StyleSheet.absoluteFill, { backgroundColor: androidWallpaperBlurTint[mode], opacity: staticBlurTintOpacity }]}
          />
        )}
      </>
    ) : (
      <>
        {BlurTargetView && <BlurTargetView ref={blurTarget} style={StyleSheet.absoluteFill}>
          {width > 0 && <View style={{ position: 'absolute', width, height, left, top: (size.height - height) / 2 }}>
            <Image resizeMode="cover" source={image} style={{ width: '100%', height: '100%' }} />
            {Motion && video !== undefined && <Motion key={video} source={video} />}
          </View>}
        </BlurTargetView>}
        {BlurView && appearance.blur > 0 && <BlurView intensity={appearance.blur * 5} blurMethod="dimezisBlurView" blurTarget={blurTarget}
          tint={mode} style={StyleSheet.absoluteFill} />}
      </>
    )}
    <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.surface, opacity: 1 - visibility / 100 }]} />
    <StatusBarBacking scene={scene} StatusBar={StatusBar} visibility={visibility} fill={wallpaperReadingFill(colors.surface, mode, appearance)} />
  </View>;
}

export function WallpaperBackdrop({
  scope = 'effective',
  choice,
  StatusBar,
}: {
  scope?: WallpaperScope;
  choice?: WallpaperChoice;
  StatusBar?: ComponentType<WallpaperStatusBarProps>;
} = {}) {
  const wallpaper = useWallpaper(scope);
  const { selected, dynamic, custom, appearance } = choice ?? wallpaper;
  if (selected === 'none' || appearance?.visibility === 0) return null;
  if (selected === 'custom') return custom && <Scene StatusBar={StatusBar} appearance={appearance} image={{ uri: custom.imageUri }}
    video={dynamic && custom.videoUri ? custom.videoUri : undefined} aspect={custom.width / custom.height} focus={0.5} />;
  const scene = wallpaperSources[selected];
  return <Scene StatusBar={StatusBar} appearance={appearance} image={scene.image()} video={dynamic ? scene.video() : undefined} aspect={16 / 9} focus={scene.focus} />;
}
