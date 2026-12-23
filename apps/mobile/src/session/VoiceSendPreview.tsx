import { useEffect, useRef } from 'react';
import { Animated, StyleSheet } from 'react-native';
import { Clock3 } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { iconSize, lineHeight, radius, typeScale } from '@/theme/tokens';

export function VoiceSendPreview({ text }: { text: string }) {
  return text ? <VoiceSendBubble text={text} /> : null;
}

function VoiceSendBubble({ text }: { text: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduced = useReduceMotionEnabled();
  const progress = useRef(new Animated.Value(reduced ? 1 : 0)).current;
  useEffect(() => {
    if (reduced) {
      progress.setValue(1);
      return;
    }
    const motion = Animated.timing(progress, { toValue: 1, duration: 160, useNativeDriver: true });
    motion.start();
    return () => motion.stop();
  }, [progress, reduced]);
  const status = t('session.presentation.composer.voice.submitting');
  return (
    <Animated.View
      accessible
      accessibilityState={{ busy: true }}
      accessibilityLabel={status + ' ' + text}
      pointerEvents="none"
      testID="voice.pendingSend"
      style={[styles.bubble, {
        opacity: progress,
        transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) }],
      }]}
    >
      <Text numberOfLines={2} style={styles.text}>{text}</Text>
      <Clock3 size={iconSize.sm} color={colors.textSecondary} />
    </Animated.View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  bubble: {
    alignSelf: 'flex-end', flexDirection: 'row', alignItems: 'center', gap: 8,
    maxWidth: '86%', paddingHorizontal: 12, paddingVertical: 8, marginBottom: 6, marginRight: 12,
    backgroundColor: colors.surfaceElevated, borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  text: {
    flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall,
  },
});
