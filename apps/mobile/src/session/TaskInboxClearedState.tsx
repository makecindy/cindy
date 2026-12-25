import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { INBOX_CLEARED_MOODS } from '@cindy/maker-shared/inbox-cleared-mood';
import { Image } from 'expo-image';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { inboxArt } from './inboxArt';
import { Text } from '@/components/AppText';
import {
  fontWeight,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

export { INBOX_CLEARED_MOODS, randomClearedMood, type InboxClearedMoodId } from '@cindy/maker-shared/inbox-cleared-mood';

const ENTRY_DURATION_MS = 3850;

export function TaskInboxClearedState({ moodId, entryPlayed }: { moodId: string; entryPlayed?: RefObject<boolean> }) {
  const { t } = useTranslation();
  const { mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const mood = INBOX_CLEARED_MOODS.find((item) => item.id === moodId) ?? INBOX_CLEARED_MOODS[0];
  const reduced = useReduceMotionEnabled();
  const [entryTheme, setEntryTheme] = useState(() => !entryPlayed?.current && reduced === false ? mode : null);
  const animate = entryTheme === mode && reduced === false;
  useLayoutEffect(() => {
    if (entryPlayed) entryPlayed.current = true;
  }, [entryPlayed]);
  useLayoutEffect(() => {
    if (!animate) setEntryTheme(null);
  }, [animate]);
  const [entryDisplayed, setEntryDisplayed] = useState(false);
  useEffect(() => {
    if (!animate || !entryDisplayed) return;
    const timer = setTimeout(() => setEntryTheme(null), ENTRY_DURATION_MS);
    return () => clearTimeout(timer);
  }, [animate, entryDisplayed]);
  const art = inboxArt[mood.id][mode];
  return (
    <View style={styles.container} testID={`home.inboxCleared.${mood.id}`}>
      <View style={styles.iconBadge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Image
          source={animate ? art.entry : art.still}
          style={styles.art}
          useAppleWebpCodec={false}
          onDisplay={animate ? () => setEntryDisplayed(true) : undefined}
          onError={animate ? () => setEntryTheme(null) : undefined}
        />
      </View>
      <Animated.View entering={animate ? FadeInDown.duration(460).delay(300).withInitialValues({ transform: [{ translateY: 8 }] }) : undefined}>
        <Text style={styles.title}>{t(`devices.list.menu.inbox.cleared.${mood.id}.title`)}</Text>
      </Animated.View>
      <Animated.View entering={animate ? FadeInDown.duration(460).delay(390).withInitialValues({ transform: [{ translateY: 8 }] }) : undefined}>
        <Text style={styles.body}>{t(`devices.list.menu.inbox.cleared.${mood.id}.body`)}</Text>
      </Animated.View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.lg,
      paddingBottom: spacing.xl,
    },
    iconBadge: {
      width: 48,
      height: 48,
    },
    art: { position: 'absolute', top: -26, left: -26, width: 100, height: 100 },
    title: {
      ...textStyles.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
      marginTop: spacing.xs,
      textAlign: 'center',
    },
    body: {
      ...textStyles.footnote,
      color: colors.textTertiary,
      maxWidth: 312,
      textAlign: 'center',
    },
  });
