import { StyleSheet, View } from 'react-native';
import { Play } from 'lucide-react-native';
import { iconSize, radius, useTheme } from '@/theme';

const MARK_SIZE = 18;

export function VideoCoverMark() {
  const { colors } = useTheme();
  return <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.overlay]}>
    <View style={[styles.mark, { backgroundColor: colors.mediaPlayBackground }]}>
      <Play size={iconSize.xxs} strokeWidth={0} color={colors.mediaPlayForeground} fill={colors.mediaPlayForeground} />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  overlay: { alignItems: 'center', justifyContent: 'center' },
  mark: { width: MARK_SIZE, height: MARK_SIZE, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', paddingLeft: 1 },
});
