import { useContext, useEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, ChevronUp, FileDiff } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { playHaptic } from '@/platform/haptics';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';
import { DisclosureReveal, DisclosureTurn, TurnTopAnchorReleaseContext } from './disclosureMotion';
import { useFoldableExpandedState } from './expandedBlockMemory';
import { MessageContentOpenButton } from './MessageContentOpenButton';
import type { MobileTurnChanges } from './mobileTurnChanges';

const VISIBLE_LIMIT = 8;

function lineStats(additions: number, deletions: number): string {
  return [additions > 0 && `+${additions}`, deletions > 0 && `−${deletions}`].filter(Boolean).join(' ');
}

export function MobileTurnChangesCard({ summary }: { summary: MobileTurnChanges }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const blockId = `turn-changes:${summary.id}`;
  const [expanded, toggleExpanded] = useFoldableExpandedState(blockId, false);
  const [showsAll, toggleShowsAll] = useFoldableExpandedState(`${blockId}:all`, false);
  const toggledId = useRef<string | null>(null);
  const toggled = toggledId.current === summary.id;
  const releaseTurnTopAnchor = useContext(TurnTopAnchorReleaseContext);
  useEffect(() => () => releaseTurnTopAnchor?.(null, blockId), [blockId, releaseTurnTopAnchor]);

  const { files } = summary;
  const single = summary.fileCount === 1 ? files[0] : undefined;
  const foldable = !single && files.length > 0;
  const title = single
    ? t('message.renderer.turnChanges.single', { name: single.name })
    : t('message.renderer.turnChanges.title', { count: summary.fileCount });
  const stats = lineStats(summary.additions, summary.deletions);
  const overflows = files.length > VISIBLE_LIMIT;
  const visible = showsAll ? files : files.slice(0, VISIBLE_LIMIT);
  const unlisted = summary.fileCount - files.length;

  const toggle = () => {
    playHaptic('selection');
    toggledId.current = summary.id;
    releaseTurnTopAnchor?.(!expanded, blockId);
    if (expanded && showsAll) toggleShowsAll();
    toggleExpanded();
  };
  const showAll = () => {
    playHaptic('selection');
    releaseTurnTopAnchor?.(true, blockId);
    toggleShowsAll();
  };

  const chevron = <ChevronRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />;
  const footerLabel = showsAll ? t('message.richAnswer.showLess') : t('files.browser.showAll');
  const FooterIcon = showsAll ? ChevronUp : ChevronDown;
  const heading = <>
    <FileDiff color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    <View style={styles.caption}>
      <Text numberOfLines={1} ellipsizeMode={single ? 'middle' : 'tail'} style={[styles.title, { color: colors.textPrimary }]}>{title}</Text>
      {summary.partial && <Text style={[styles.detail, { color: colors.textSecondary }]}>{t('message.renderer.turnChanges.partial')}</Text>}
    </View>
    {!!stats && <Text style={[styles.detail, { color: colors.textSecondary }]}>{stats}</Text>}
    {foldable && (expanded || toggled
      ? <DisclosureTurn key={summary.id} expanded={expanded} startsClosed={toggled}>{chevron}</DisclosureTurn>
      : chevron)}
  </>;

  return <View testID="message.turnChanges"
    style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
    {foldable
      ? <MessageContentOpenButton testID="message.turnChanges.toggle" style={styles.header} onPress={toggle} expanded={expanded}
          accessibilityLabel={[title, stats, summary.partial && t('message.renderer.turnChanges.partial')].filter(Boolean).join(' · ')}>{heading}</MessageContentOpenButton>
      : <View style={styles.header}>{heading}</View>}
    {foldable && expanded && <DisclosureReveal key={summary.id} fresh={toggled}
      style={[styles.list, { borderColor: colors.border }]}>
      {visible.map((file, index) => <View key={index} style={styles.row}>
        <View style={styles.icon}>
          <FileTypeIcon name={file.name} color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
        </View>
        <View style={styles.label}>
          <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.name, { color: colors.textPrimary }]}>{file.name}</Text>
          {!!file.folder && <Text numberOfLines={1} ellipsizeMode="head" style={[styles.folder, { color: colors.textTertiary }]}>{file.folder}</Text>}
        </View>
        <Text style={[styles.detail, { color: colors.textTertiary }]}>{lineStats(file.additions, file.deletions)}</Text>
      </View>)}
      {unlisted > 0 && (showsAll || !overflows) && <Text style={[styles.unlisted, { color: colors.textTertiary }]}>
        {t('session.checkout.moreFiles', { count: unlisted })}
      </Text>}
      {overflows && <MessageContentOpenButton testID="message.turnChanges.more" accessibilityLabel={footerLabel}
        onPress={showsAll ? toggle : showAll} style={styles.footer}>
        <Text style={[styles.footerLabel, { color: colors.textSecondary }]}>{footerLabel}</Text>
        <FooterIcon size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
      </MessageContentOpenButton>}
    </DisclosureReveal>}
  </View>;
}

const styles = StyleSheet.create({
  card: { alignSelf: 'stretch', maxWidth: 440, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container, paddingHorizontal: spacing.md },
  header: { flexDirection: 'row', alignItems: 'center', minHeight: 48, paddingVertical: spacing.sm, gap: spacing.sm },
  caption: { flex: 1 },
  title: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  detail: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'] },
  list: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 36, gap: spacing.sm },
  icon: { width: iconSize.lg, alignItems: 'center' },
  label: { flex: 1, flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  name: { flexShrink: 1, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  folder: { flexShrink: 1000, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  unlisted: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, paddingVertical: spacing.sm },
  footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 44, gap: spacing.xs },
  footerLabel: { flexShrink: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
});
