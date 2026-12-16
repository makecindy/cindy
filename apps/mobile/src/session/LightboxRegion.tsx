import { Image } from 'expo-image';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { useEffect, useState } from 'react';
import { Platform, type ViewProps } from 'react-native';
import Animated, { type AnimatedProps } from 'react-native-reanimated';

const available = Platform.OS === 'android'
  && requireOptionalNativeModule<{ regionAvailable: boolean }>('CindyLightbox')?.regionAvailable;
const Region = available
  ? Animated.createAnimatedComponent(requireNativeViewManager<ViewProps & { fileUri: string }>('CindyLightbox'))
  : null;

export function LightboxRegion({ uri, style }: { uri: string; style: AnimatedProps<ViewProps>['style'] }) {
  const [fileUri, setFileUri] = useState<string | null>(null);
  useEffect(() => {
    if (!Region || !/^https?:\/\//i.test(uri)) return;
    let current = true;
    void Image.getCachePathAsync(uri).then((path) => {
      if (current && path) setFileUri(path.startsWith('/') ? `file://${path}` : path);
    }).catch(() => {});
    return () => { current = false; };
  }, [uri]);
  const source = uri.startsWith('file://') ? uri : fileUri;
  return Region && source?.startsWith('file://')
    ? <Region pointerEvents="none" fileUri={source} style={style} />
    : null;
}
