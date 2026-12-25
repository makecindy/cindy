import { useContext, useSyncExternalStore } from 'react';
import { Platform, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { GeometryContext } from '@/platform/geometryContext';
import {
  composerGeometry,
  composerPillHeight,
  composerRestingBottom,
  isPlausibleComposerOrigin,
  type ComposerMorphOrigin,
} from './composerGeometry';

let geometry: ComposerMorphOrigin | null = null;
const listeners = new Set<() => void>();
const entries = new Map<string, { origin: ComposerMorphOrigin; at: number }>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function __resetComposerGeometryForTest() {
  geometry = null;
  entries.clear();
  listeners.forEach(listener => listener());
}

export function rememberComposerGeometry(origin: ComposerMorphOrigin) {
  if (!isPlausibleComposerOrigin(origin, origin?.windowWidth, origin?.windowHeight)) return;
  if (geometry && ['x', 'y', 'width', 'height', 'windowWidth', 'windowHeight'].every(key => geometry![key as keyof ComposerMorphOrigin] === origin[key as keyof ComposerMorphOrigin])) return;
  geometry = origin;
  listeners.forEach(listener => listener());
}
export function rememberComposerEntry(origin: ComposerMorphOrigin): string {
  rememberComposerGeometry(origin);
  entries.clear();
  entries.set(origin.id, { origin, at: Date.now() });
  return origin.id;
}
export function readComposerEntry(id: string | undefined): ComposerMorphOrigin | null {
  const value = id ? entries.get(id) : undefined;
  return value && Date.now() - value.at < 2500 ? value.origin : null;
}
export function useComposerDock() {
  const origin = useSyncExternalStore(subscribe, () => geometry);
  const adaptive = useContext(GeometryContext);
  const window = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const width = adaptive?.width ?? window.width;
  const height = adaptive?.height ?? window.height;
  const safeBottom = adaptive?.insets.bottom ?? safe.bottom;
  return {
    enabled: Platform.OS === 'ios',
    restingBottom: composerRestingBottom(origin, width, height, safeBottom),
    keyboardGap: composerGeometry.keyboardGap,
    pillHeight: composerPillHeight(origin, width, height, safeBottom),
  };
}
