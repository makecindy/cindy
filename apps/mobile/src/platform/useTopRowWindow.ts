import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAdaptiveWindow } from './AdaptiveWindowContext';
import type { WindowGeometry } from './windowGeometry';

export function useTopRowWindow(): WindowGeometry {
  const window = useAdaptiveWindow();
  const insets = useSafeAreaInsets();
  const pad = Platform.OS === 'ios' && Platform.isPad;
  const horizontal = useSafeAreaInsets(pad ? { cornerAdaptation: 'horizontal' } : undefined);
  const vertical = useSafeAreaInsets(pad ? { cornerAdaptation: 'vertical' } : undefined);
  if (!pad || horizontal.left <= insets.left || vertical.top <= insets.top) return { ...window, insets };
  return {
    ...window, insets,
    regions: [...window.regions, { kind: 'occlusion', x: 0, y: 0, width: horizontal.left, height: vertical.top }],
  };
}
