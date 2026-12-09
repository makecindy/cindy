import { ArrowUpRight, ListTodo } from 'lucide-react-native';
import { Linking, Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { BotGroupMessageView, BotGroupTaskCardView } from '@cindy/maker-shared/botGroupChat';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { CompanionTaskCard } from './CompanionMessageCard';

export function BotGroupLiveTaskCard({ task }: { task: NonNullable<BotGroupMessageView['liveTask']> }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const title = task.title || t('groupChat.task.untitled');
  const status = [task.requesterName ? t('groupChat.task.askedBy', { requester: task.requesterName }) : '',
    t(`groupChat.task.live.${task.state}`), task.summary].filter(Boolean).join(' · ');
  return <View style={styles.card} testID="botGroup.liveTask" accessibilityLabel={`${title} · ${status}`}>
    <ListTodo size={iconSize.sm} color={colors.textTertiary} style={styles.icon} />
    <View style={styles.body}>
      <Text numberOfLines={2} style={styles.title}>{title}</Text>
      <Text numberOfLines={2} style={styles.state}>{status}</Text>
      {task.prUrl ? <Pressable accessibilityRole="link" testID="botGroup.liveTask.pr" hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
        onPress={() => { void Linking.openURL(task.prUrl!).catch(() => undefined); }}
        style={({ pressed }) => [styles.pr, pressed && styles.prPressed]}>
        <Text style={styles.prText}>{t('groupChat.task.pr', { number: task.prUrl.split('/').pop() })}</Text>
        <ArrowUpRight size={iconSize.xs} color={colors.textSecondary} />
      </Pressable> : null}
    </View>
  </View>;
}

export function BotGroupTaskCard({ task, owned, deviceId }: { task: BotGroupTaskCardView; owned: boolean; deviceId: string }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  if (owned && deviceId && task.meta.parentSessionId) {
    return <View testID="botGroup.task.live">
      <CompanionTaskCard deviceId={deviceId} parentSessionId={task.meta.parentSessionId} meta={task.meta} />
    </View>;
  }
  const state = t(`groupChat.task.state.${task.state}`);
  return <View style={styles.card} testID="botGroup.task" accessibilityLabel={`${task.title} · ${state}`}>
    <ListTodo size={iconSize.sm} color={colors.textTertiary} style={styles.icon} />
    <View style={styles.body}>
      <Text numberOfLines={2} style={styles.title}>{task.title}</Text>
      <Text style={styles.state}>{state}</Text>
      {task.state === 'waiting' && task.summary ? <Text style={styles.summary}>{task.summary}</Text> : null}
    </View>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, alignSelf: 'stretch',
    backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  icon: { marginTop: 3 },
  body: { flex: 1, minWidth: 0, gap: 2 },
  title: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  state: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  summary: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  pr: { flexDirection: 'row', alignItems: 'center', gap: 2, alignSelf: 'flex-start', marginTop: 2 },
  prPressed: { opacity: 0.6 },
  prText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
});
