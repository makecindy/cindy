import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { BotGroupQuoteDisplay } from '@cindy/maker-shared/botGroupChat';
import { Text } from '@/components/AppText';
import { playHaptic } from '@/platform/haptics';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { useTriggerMessageLongPress } from './botGroupMessageGestureContext';

const COMPACT_HIT_SLOP = { top: 10, bottom: 10, left: 4, right: 4 } as const;

export function BotGroupQuote({ display, align = 'left', surface = 'plain', onPress }: {
  display: BotGroupQuoteDisplay;
  align?: 'left' | 'right';
  surface?: 'plain' | 'compact' | 'inline';
  onPress?: () => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const triggerMessageLongPress = useTriggerMessageLongPress();
  const deleted = display.state === 'deleted';
  const rawSummary = deleted
    ? t('groupChat.quote.deleted')
    : display.excerpt || (display.attachmentName && display.attachmentCount > 1
      ? t('groupChat.quote.attachments', { name: display.attachmentName, total: display.attachmentCount })
      : display.attachmentName ?? '');
  const summary = rawSummary.replace(/\s+/g, ' ').trim();
  const plain = surface === 'plain';
  const compact = surface === 'compact';
  const content = plain ? (
    <>
      <Text numberOfLines={1} style={styles.authorPlain}>{display.authorName}</Text>
      <Text numberOfLines={1} style={deleted ? styles.deleted : styles.excerptPlain}>{summary}</Text>
    </>
  ) : compact ? (
    <>
      <View pointerEvents="none" style={styles.hairlineBar} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.authorCompact}>{display.authorName}</Text>
      {summary ? (
        <Text numberOfLines={1} ellipsizeMode="tail" style={deleted ? styles.deletedCompact : styles.excerptCompact}>
          {summary}
        </Text>
      ) : null}
    </>
  ) : (
    <>
      <View pointerEvents="none" style={styles.accentBarInline} />
      <View style={styles.textColumn}>
        <Text numberOfLines={1} style={styles.author}>{display.authorName}</Text>
        <Text numberOfLines={1} style={deleted ? styles.deleted : styles.excerpt}>{summary}</Text>
      </View>
    </>
  );
  const label = t('groupChat.quote.label', { name: display.authorName, summary });
  const containerStyle = plain
    ? styles.plain
    : compact
      ? [styles.compact, deleted && styles.compactDeleted]
      : styles.inline;
  return onPress ? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      delayLongPress={260}
      hitSlop={compact ? COMPACT_HIT_SLOP : undefined}
      onPress={() => {
        playHaptic('selection');
        onPress();
      }}
      onLongPress={triggerMessageLongPress ?? undefined}
      style={({ pressed }) => [containerStyle, !compact && styles.fill, pressed && styles.pressed]}
      testID="botGroup.quote"
    >
      {content}
    </Pressable>
  ) : (
    <View
      accessible
      accessibilityLabel={label}
      style={[containerStyle, align === 'right' && styles.right]}
      testID="botGroup.quote"
    >
      {content}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  plain: { maxWidth: '86%', borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: spacing.md, gap: 2 },
  compact: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    minHeight: 24,
    gap: spacing.xs + 2,
    paddingVertical: 2,
  },
  compactDeleted: { opacity: 0.75 },
  hairlineBar: {
    width: 2,
    height: 14,
    borderRadius: radius.pill,
    backgroundColor: colors.border,
    flexShrink: 0,
  },
  inline: { flexDirection: 'row', alignItems: 'stretch', gap: spacing.sm },
  accentBarInline: { width: 2, borderRadius: radius.pill, backgroundColor: colors.border, marginVertical: 2 },
  textColumn: { flexShrink: 1, minWidth: 0, gap: 1 },
  right: { alignSelf: 'flex-end' },
  fill: { maxWidth: '100%' },
  pressed: { opacity: 0.72 },
  authorPlain: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  excerptPlain: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  authorCompact: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, flexShrink: 0, maxWidth: '45%' },
  excerptCompact: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, flexShrink: 1, minWidth: 0 },
  author: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  excerpt: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  deleted: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  deletedCompact: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, flexShrink: 1, minWidth: 0 },
});
