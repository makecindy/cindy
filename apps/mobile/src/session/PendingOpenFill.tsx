import { memo, useLayoutEffect } from 'react';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import Reanimated from 'react-native-reanimated';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useTheme } from '@/theme';
import { motionDuration } from '@/theme/tokens';
import { useWallpaper } from '@/theme/wallpaper';
import { resolveSidebarActiveFill } from './HomeActiveSelectionContext';
import { handOverPendingOpen, usePendingOpenPhase, type PendingOpenTarget } from './pendingOpen';

export const PendingOpenFill = memo(function PendingOpenFill({ kind, id, deviceId, becomesCurrent, hidden, style }: PendingOpenTarget & {
  becomesCurrent?: boolean;
  hidden?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const phase = usePendingOpenPhase({ kind, id, deviceId }, becomesCurrent);
  useLayoutEffect(() => { if (becomesCurrent && hidden) handOverPendingOpen({ kind, id, deviceId }); }, [becomesCurrent, deviceId, hidden, id, kind]);
  if (phase === 'off' || hidden) return null;
  return <LitFill leaving={phase === 'leaving'} style={style} />;
});

function LitFill({ leaving, style }: { leaving: boolean; style?: StyleProp<ViewStyle> }) {
  const { colors, mode } = useTheme();
  const wallpaper = useWallpaper();
  const reduceMotion = useReduceMotionEnabled() !== false;
  if (leaving && reduceMotion) return null;
  return <Reanimated.View pointerEvents="none" testID="home.pendingOpen" style={[StyleSheet.absoluteFill, style, {
    backgroundColor: resolveSidebarActiveFill(colors, mode, wallpaper),
    opacity: leaving ? 0 : 1,
    transitionProperty: 'opacity',
    transitionDuration: motionDuration.exit,
  }]} />;
}
