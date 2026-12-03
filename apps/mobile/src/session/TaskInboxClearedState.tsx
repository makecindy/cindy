import { Armchair, Coffee, Headphones, MoonStar, Sprout, Sun, type LucideIcon } from 'lucide-react-native';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import {
  fontWeight,
  iconSize,
  iconStroke,
  radius,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

/**
 * 待处理清空后的鼓励（task-inbox.md「清空待处理」）：一个安静的中性色线性图标加两行文案，
 * 每次清空随机挑一套，让用户知道事情都处理完了、可以歇一会儿。只用中性色，不加动画。
 */
export const INBOX_CLEARED_MOODS = [
  { id: 'coffee', Icon: Coffee },
  { id: 'sun', Icon: Sun },
  { id: 'moon', Icon: MoonStar },
  { id: 'sprout', Icon: Sprout },
  { id: 'armchair', Icon: Armchair },
  { id: 'music', Icon: Headphones },
] as const satisfies readonly { id: string; Icon: LucideIcon }[];

export type InboxClearedMoodId = (typeof INBOX_CLEARED_MOODS)[number]['id'];

export function randomClearedMood(
  random = Math.random,
  exclude?: InboxClearedMoodId,
): InboxClearedMoodId {
  const pool = exclude
    ? INBOX_CLEARED_MOODS.filter((item) => item.id !== exclude)
    : INBOX_CLEARED_MOODS;
  const list = pool.length > 0 ? pool : INBOX_CLEARED_MOODS;
  return list[Math.floor(random() * list.length) % list.length].id;
}

export function TaskInboxClearedState({ moodId }: { moodId: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const mood = INBOX_CLEARED_MOODS.find((item) => item.id === moodId) ?? INBOX_CLEARED_MOODS[0];
  const { Icon } = mood;
  return (
    <View style={styles.container} testID={`home.inboxCleared.${mood.id}`}>
      <View style={styles.iconBadge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Icon color={colors.textTertiary} size={iconSize.xl} strokeWidth={iconStroke.thin} />
      </View>
      <Text style={styles.title}>{t(`devices.list.menu.inbox.cleared.${mood.id}.title`)}</Text>
      <Text style={styles.body}>{t(`devices.list.menu.inbox.cleared.${mood.id}.body`)}</Text>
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
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceChip,
      alignItems: 'center',
      justifyContent: 'center',
    },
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
