import { useRef, useState, type ComponentRef } from 'react';
import { Image, Platform, StyleSheet, View, type ImageSourcePropType } from 'react-native';
import { useTheme } from './ThemeProvider';
import { defaultWallpaperAppearance, useWallpaper, wallpaperSources, wallpaperVisibility, wallpaperReadingFill, type WallpaperScope, type WallpaperChoice, type WallpaperAppearance } from './wallpaper';

function AndroidStatusBarBacking({ fill }: { fill: string }) {
  // Its native insets describe the overlap of this particular view with the window bars.
  const { SafeAreaListener } = require('react-native-safe-area-context') as typeof import('react-native-safe-area-context');
  const [top, setTop] = useState(0);
  return <SafeAreaListener style={StyleSheet.absoluteFill} onChange={({ insets }) => setTop(insets.top)}>
    {top > 0 && <View testID="wallpaper.statusBar" style={{ height: top, backgroundColor: fill }} />}
  </SafeAreaListener>;
}

function Scene({ image, video, aspect, focus, appearance = defaultWallpaperAppearance }: {
  image: ImageSourcePropType; video?: number | string; aspect: number; focus: number; appearance?: WallpaperAppearance;
}) {
  const { mode, colors } = useTheme();
  // Native blur is needed only for a selected scene. Plain task screens should
  // not initialize Expo's blur runtime just by importing their backdrop.
  const { BlurTargetView, BlurView } = require('expo-blur') as typeof import('expo-blur');
  const blurTarget = useRef<ComponentRef<typeof View>>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const width = Math.max(size.width, size.height * aspect);
  const height = width / aspect;
  const left = Math.min(0, Math.max(size.width - width, size.width / 2 - width * focus));
  const Motion = video !== undefined ? (require('./WallpaperMotion') as typeof import('./WallpaperMotion')).WallpaperMotion : null;
  return <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
    style={[StyleSheet.absoluteFill, { overflow: 'hidden', backgroundColor: colors.surface }]}
    onLayout={({ nativeEvent: { layout } }) => setSize(previous =>
      previous.width === layout.width && previous.height === layout.height ? previous :
        { width: layout.width, height: layout.height })}>
    <BlurTargetView ref={blurTarget} style={StyleSheet.absoluteFill}>
      {width > 0 && <View style={{ position: 'absolute', width, height, left, top: (size.height - height) / 2 }}>
        <Image resizeMode="cover" source={image} style={{ width: '100%', height: '100%' }} />
        {Motion && video !== undefined && <Motion key={video} source={video} />}
      </View>}
    </BlurTargetView>
    {appearance.blur > 0 && <BlurView intensity={appearance.blur * 5} blurMethod="dimezisBlurView" blurTarget={blurTarget}
      tint={mode} style={StyleSheet.absoluteFill} />}
    <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.surface, opacity: 1 - wallpaperVisibility(appearance.visibility, mode) / 100 }]} />
    {Platform.OS === 'android' && <AndroidStatusBarBacking fill={wallpaperReadingFill(colors.surface, mode, appearance)} />}
  </View>;
}

export function WallpaperBackdrop({
  scope = 'effective',
  choice,
}: {
  /** `'effective'` follows the active buddy override; `'app'` always renders the global app wallpaper. */
  scope?: WallpaperScope;
  /** Explicit preview choice (e.g. inside the buddy wallpaper picker). */
  choice?: WallpaperChoice;
} = {}) {
  const wallpaper = useWallpaper(scope);
  const { selected, dynamic, custom, appearance } = choice ?? wallpaper;
  if (selected === 'none' || appearance?.visibility === 0) return null;
  if (selected === 'custom') return custom && <Scene appearance={appearance} image={{ uri: custom.imageUri }}
    video={dynamic && custom.videoUri ? custom.videoUri : undefined} aspect={custom.width / custom.height} focus={0.5} />;
  const scene = wallpaperSources[selected];
  return <Scene appearance={appearance} image={scene.image()} video={dynamic ? scene.video() : undefined} aspect={16 / 9} focus={scene.focus} />;
}
