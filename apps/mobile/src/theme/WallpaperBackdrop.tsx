import { useCallback, useEffect, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Image, Platform, StyleSheet, View, type ImageSourcePropType } from 'react-native';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { useTheme } from './ThemeProvider';
import {
  ensureMobileParallaxScene,
  getCachedMobileParallaxScene,
  hasBuiltinMobileParallax,
} from './parallaxCdnCache';
import {
  defaultWallpaperAppearance,
  resolveWallpaperMotionMode,
  useWallpaper,
  wallpaperParallaxIntensity,
  wallpaperSources,
  wallpaperVisibility,
  wallpaperReadingFill,
  type MobileParallaxSceneAsset,
  type SceneId,
  type WallpaperScope,
  type WallpaperChoice,
  type WallpaperAppearance,
} from './wallpaper';

function StatusBarBacking({ fill, scene }: { fill: string; scene: RefObject<ComponentRef<typeof View> | null> }) {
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
    {overlap > 0 && <View testID="wallpaper.statusBar" style={{ height: overlap, backgroundColor: fill }} />}
  </SafeAreaListener>;
}

function Scene({ image, video, parallax, aspect, focus, appearance = defaultWallpaperAppearance }: {
  image: ImageSourcePropType;
  video?: number | string;
  parallax?: MobileParallaxSceneAsset | null;
  aspect: number;
  focus: number;
  appearance?: WallpaperAppearance;
}) {
  const { mode, colors } = useTheme();
  const { BlurTargetView, BlurView } = require('expo-blur') as typeof import('expo-blur');
  const scene = useRef<ComponentRef<typeof View>>(null);
  const blurTarget = useRef<ComponentRef<typeof View>>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const width = Math.max(size.width, size.height * aspect);
  const height = width / aspect;
  const left = Math.min(0, Math.max(size.width - width, size.width / 2 - width * focus));
  const Parallax = parallax ? (require('./WallpaperParallax') as typeof import('./WallpaperParallax')).WallpaperParallax : null;
  const Motion = !Parallax && video !== undefined ? (require('./WallpaperMotion') as typeof import('./WallpaperMotion')).WallpaperMotion : null;
  return <View ref={scene} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
    style={[StyleSheet.absoluteFill, { overflow: 'hidden', backgroundColor: colors.surface }]}
    onLayout={({ nativeEvent: { layout } }) => setSize(previous =>
      previous.width === layout.width && previous.height === layout.height ? previous :
        { width: layout.width, height: layout.height })}>
    <BlurTargetView ref={blurTarget} style={StyleSheet.absoluteFill}>
      {width > 0 && <View style={{ position: 'absolute', width, height, left, top: (size.height - height) / 2 }}>
        <Image resizeMode="cover" source={image} style={{ width: '100%', height: '100%' }} />
        {Parallax && parallax && (
          <Parallax
            sceneAsset={parallax}
            width={width}
            height={height}
            intensity={wallpaperParallaxIntensity(appearance.parallaxIntensity) / 100}
          />
        )}
        {Motion && video !== undefined && <Motion key={video} source={video} />}
      </View>}
    </BlurTargetView>
    {appearance.blur > 0 && <BlurView intensity={appearance.blur * 5} blurMethod="dimezisBlurView" blurTarget={blurTarget}
      tint={mode} style={StyleSheet.absoluteFill} />}
    <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.surface, opacity: 1 - wallpaperVisibility(appearance.visibility, mode) / 100 }]} />
    <StatusBarBacking scene={scene} fill={wallpaperReadingFill(colors.surface, mode, appearance)} />
  </View>;
}

export function WallpaperBackdrop({
  scope = 'effective',
  choice,
}: {
  scope?: WallpaperScope;
  choice?: WallpaperChoice;
} = {}) {
  const wallpaper = useWallpaper(scope);
  const resolvedChoice = choice ?? wallpaper;
  const { selected, custom, appearance } = resolvedChoice;
  const motionMode = resolveWallpaperMotionMode(resolvedChoice);
  const builtinParallaxId: SceneId | null =
    selected !== 'none' &&
    selected !== 'custom' &&
    appearance?.visibility !== 0 &&
    motionMode === 'parallax' &&
    hasBuiltinMobileParallax(selected)
      ? selected
      : null;
  const [downloadedParallax, setDownloadedParallax] = useState<{
    id: SceneId;
    asset: MobileParallaxSceneAsset;
  } | null>(() => {
    if (!builtinParallaxId) return null;
    const cached = getCachedMobileParallaxScene(builtinParallaxId);
    return cached ? { id: builtinParallaxId, asset: cached } : null;
  });

  useEffect(() => {
    if (!builtinParallaxId) return;
    const cached = getCachedMobileParallaxScene(builtinParallaxId);
    if (cached) {
      setDownloadedParallax((prev) =>
        prev?.id === builtinParallaxId && prev.asset === cached
          ? prev
          : { id: builtinParallaxId, asset: cached },
      );
      return;
    }
    let active = true;
    void ensureMobileParallaxScene(builtinParallaxId).then((asset) => {
      if (!active || !asset) return;
      setDownloadedParallax({ id: builtinParallaxId, asset });
    });
    return () => {
      active = false;
    };
  }, [builtinParallaxId]);

  if (selected === 'none' || appearance?.visibility === 0) return null;
  if (selected === 'custom') return custom && <Scene appearance={appearance} image={{ uri: custom.imageUri }}
    video={motionMode === 'dynamic' && custom.videoUri ? custom.videoUri : undefined}
    parallax={(motionMode === 'parallax' || motionMode === 'dynamic') && custom.parallaxScene ? custom.parallaxScene : undefined}
    aspect={custom.width / custom.height} focus={custom.parallaxScene?.scene.focus ?? 0.5} />;
  const scene = wallpaperSources[selected];
  const sceneParallax =
    motionMode === 'parallax'
      ? (scene.parallax?.() ??
        (downloadedParallax?.id === selected ? downloadedParallax.asset : undefined))
      : undefined;
  return <Scene appearance={appearance} image={scene.image()}
    video={motionMode === 'dynamic' ? scene.video() : undefined}
    parallax={sceneParallax}
    aspect={sceneParallax ? sceneParallax.scene.width / sceneParallax.scene.height : 16 / 9}
    focus={sceneParallax?.scene.focus ?? scene.focus} />;
}
