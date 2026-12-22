import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { BotGroupQuoteDisplay } from '@cindy/maker-shared/botGroupChat';
import { Text } from '@/components/AppText';
import { playHaptic } from '@/platform/haptics';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { isWallpaperActive, useWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import { useTriggerMessageLongPress } from './botGroupMessageGestureContext';

export function BotGroupQuote({ display, align = 'left', surface = 'plain', standalone = false, onPress }: {
  display: BotGroupQuoteDisplay;
  align?: 'left' | 'right';
  surface?: 'plain' | 'card' | 'inline';
  standalone?: boolean;
  onPress?: () => void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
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
  const content = plain ? (
    <>
      <Text numberOfLines={1} style={styles.authorPlain}>{display.authorName}</Text>
      <Text numberOfLines={1} style={deleted ? styles.deleted : styles.excerptPlain}>{summary}</Text>
    </>
  ) : (
    <>
      <View
        pointerEvents="none"
        style={surface === 'inline' ? styles.accentBarInline : styles.accentBarCard}
      />
      <View style={styles.textColumn}>
        <Text numberOfLines={1} style={styles.author}>{display.authorName}</Text>
        <Text numberOfLines={1} style={deleted ? styles.deleted : styles.excerpt}>{summary}</Text>
      </View>
    </>
  );
  const label = t('groupChat.quote.label', { name: display.authorName, summary });
  const containerStyle = plain
    ? styles.plain
    : surface === 'inline'
      ? styles.inline
      : standalone && isWallpaperActive(wallpaper, paperAppearance)
        ? [styles.card, { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance) }]
        : styles.card;
  return onPress ? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      delayLongPress={260}
      onPress={() => {
        playHaptic('selection');
        onPress();
      }}
      onLongPress={triggerMessageLongPress ?? undefined}
      style={({ pressed }) => [containerStyle, styles.fill, pressed && styles.pressed]}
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
  card: { position: 'relative', overflow: 'hidden', maxWidth: '92%', minHeight: 44, justifyContent: 'center', borderRadius: radius.control, backgroundColor: `${colors.botUnread}0A`, paddingHorizontal: spacing.sm + 2, paddingVertical: 5 },
  inline: { flexDirection: 'row', alignItems: 'stretch', gap: spacing.sm },
  accentBarCard: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3, backgroundColor: `${colors.botUnread}66` },
  accentBarInline: { width: 3, borderRadius: radius.pill, backgroundColor: `${colors.botUnread}66`, marginVertical: 2 },
  textColumn: { flexShrink: 1, minWidth: 0, gap: 1 },
  right: { alignSelf: 'flex-end' },
  fill: { maxWidth: '100%' },
  pressed: { opacity: 0.72 },
  authorPlain: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  excerptPlain: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  author: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  excerpt: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  deleted: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
});
