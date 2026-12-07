import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useHomeSessionResume } from '@/session/useHomeSessionResume';
import { StyleSheet, View } from 'react-native';
import { MobileHome } from '@/session/HomeSurface';
import { SessionHeaderNativeBlur } from '@/session/SessionHeaderNativeControls';
import { useHomeMode } from '@/session/useHomeMode';
import { useOptionalHeaderHeight } from '@/session/useOptionalHeaderHeight';

/** One home, as on desktop: teammates are the section at the top of the task list. */
export default function HomeScreen() {
  useHomeSessionResume();
  const navigation = useHomeMode();
  const readingSurface = useWallpaperReadingSurface(useWallpaper('app'));
  const headerHeight = useOptionalHeaderHeight();
  // The teammate section's stored fold is part of the first frame.
  if (!navigation.hydrated) return null;
  return <View style={styles.home}>
    <MobileHome />
    {!readingSurface && <SessionHeaderNativeBlur height={headerHeight} />}
  </View>;
}

const styles = StyleSheet.create({ home: { flex: 1 } });
