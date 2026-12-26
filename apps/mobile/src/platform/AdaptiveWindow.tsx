import { useMemo, useState, type ReactNode } from 'react';
import { Dimensions, Platform, StyleSheet, View, useWindowDimensions, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { withPadWindowControls, type WindowGeometry } from './windowGeometry';

import { GeometryContext } from './AdaptiveWindowContext';
type GeometrySnapshot = Pick<WindowGeometry, 'width' | 'height' | 'regions' | 'reservedRegionsSupported'> & Partial<WindowGeometry>;
const moduleName = Platform.OS === 'ios' ? 'XdtIosActionSheet' : Platform.OS === 'android' ? 'CindyWindowLayout' : null;
const native = moduleName
  ? requireOptionalNativeModule<{ windowLayoutAvailable?: boolean }>(moduleName) : null;
const Probe = native?.windowLayoutAvailable
  ? requireNativeViewManager<ViewProps & { onGeometryChange(event: { nativeEvent: GeometrySnapshot }): void }>(moduleName!) : null;

export function AdaptiveWindowProvider({ children }: { children: ReactNode }) {
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [geometry, setGeometry] = useState<GeometrySnapshot | null>(null);
  const current = geometry && Math.abs(geometry.width - window.width) < 1 && Math.abs(geometry.height - window.height) < 1
    ? geometry : null;
  const snapshot = useMemo<WindowGeometry>(() => {
    if (Platform.OS === 'ios' && geometry?.insets
      && geometry.regularWidth !== undefined && geometry.regularHeight !== undefined
      && geometry.barEdge !== undefined) return geometry as WindowGeometry;
    return {
      width: window.width, height: window.height, insets,
      regularWidth: window.width >= 600, regularHeight: window.height >= 600,
      barEdge: 'none', regions: [], reservedRegionsSupported: false,
      ...current,
    };
  }, [geometry, current, window.width, window.height, insets]);
  const screen = Platform.OS === 'ios' && Platform.isPad && Number.parseInt(String(Platform.Version), 10) >= 26
    ? Dimensions.get('screen') : null;
  const value = useMemo(() => screen ? withPadWindowControls(snapshot, screen) : snapshot, [snapshot, screen]);
  return <GeometryContext.Provider value={value}>
    <View style={styles.root}>
      {children}
      {Probe ? <Probe pointerEvents="none" style={StyleSheet.absoluteFill}
        onGeometryChange={(event) => setGeometry(event.nativeEvent)} /> : null}
    </View>
  </GeometryContext.Provider>;
}

const styles = StyleSheet.create({ root: { flex: 1 } });
