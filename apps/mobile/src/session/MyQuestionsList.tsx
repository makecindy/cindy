import { useEffect, useMemo, useRef } from 'react';
import { AccessibilityInfo, Platform, Pressable, StyleSheet, View, type ScrollViewProps } from 'react-native';
import { LegendList, type LegendListRef } from '@legendapp/list/react-native';
import { Bot, Crown, File, FileImage, Forward, Ghost, MessageSquare, Send } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { messageBubbleBase, userMessageBubble } from './messageBubbleStyles';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { FileBrowserSegmentedControl } from './FileBrowserSegmentedControl';
import { agentSenderName, imSourceHeaderTitle, sessionOriginLabel, sourcePluginLabel } from './messageSourceLabels';
import type { MyQuestion } from './myQuestions';

export interface MyQuestionsMenu {
  questions: readonly MyQuestion[];
  current(questions: readonly MyQuestion[]): string | undefined;
  hasOlder: boolean;
  hasMoreCount?: boolean;
  loadingEarlier: boolean;
  loadError?: 'retry' | 'unavailable' | null;
  onLoadEarlier(): void;
  onJump(clientId: string): void;
}

export function MyQuestionsCount({ count, hasMoreCount, mixed, filtered, onChange }: { count: number; hasMoreCount?: boolean; mixed: boolean; filtered: boolean; onChange(value: boolean): void }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const countLabel = t(hasMoreCount ? 'session.questions.countMore' : 'session.questions.count', { count });
  return <View>
    {mixed ? <FileBrowserSegmentedControl value={filtered ? 'mine' : 'all'} onChange={value => onChange(value === 'mine')}
      accessibilityLabel={t(filtered ? 'session.questions.onlyMine' : 'session.questions.showAll')}
      options={[
        { value: 'all', label: t('session.questions.all'), accessibilityLabel: t('session.questions.showAll') },
        { value: 'mine', label: t('session.questions.mine'), accessibilityLabel: t('session.questions.onlyMine') },
      ]} style={styles.filter} testID="session.myQuestions.filter" /> : null}
    <Text style={styles.count} accessibilityLabel={countLabel}>{countLabel}</Text>
  </View>;
}

type Row = MyQuestion | { earlier: true };
const EARLIER = { earlier: true } as const;

export function MyQuestionsList({ model, currentId, scrollProps }: {
  model: MyQuestionsMenu;
  currentId?: string;
  scrollProps: Pick<ScrollViewProps, 'style' | 'contentContainerStyle' | 'keyboardShouldPersistTaps' | 'testID'>;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { colors: bubble } = useUserBubbleAppearance();
  const loadErrorText = model.loadError
    ? t(model.loadError === 'retry' ? 'session.questions.loadFailed' : 'session.questions.indexUnavailable') : null;
  const onLoadEarlier = useStableCallback(model.onLoadEarlier);
  const onJump = useStableCallback(model.onJump);
  const bubbleBackground = bubble?.background;
  const bubbleBorder = bubble?.border;
  const language = i18n?.language;
  const listExtraData = useMemo(
    () => ({
      hasOlder: model.hasOlder,
      loadingEarlier: model.loadingEarlier,
      loadErrorText,
      currentId,
      colors,
      bubbleBackground,
      bubbleBorder,
      language,
    }),
    [model.hasOlder, model.loadingEarlier, loadErrorText, currentId, colors, bubbleBackground, bubbleBorder, language],
  );
  useEffect(() => {
    if (loadErrorText && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibilityWithOptions(loadErrorText, { queue: true });
    }
  }, [loadErrorText]);
  const showEarlierRow = model.hasOlder || !!loadErrorText;
  const rows = useMemo<readonly Row[]>(() => showEarlierRow ? [EARLIER, ...model.questions] : model.questions, [showEarlierRow, model.questions]);
  const ref = useRef<LegendListRef>(null);
  const positionedHeight = useRef<number | undefined>(undefined);
  const hasInteracted = useRef(false);
  return <LegendList<Row>
    {...scrollProps}
    ref={ref}
    data={rows}
    extraData={listExtraData}
    keyExtractor={row => 'earlier' in row ? 'earlier' : row.clientId}
    estimatedItemSize={44}
    recycleItems={false}
    maintainVisibleContentPosition={{ data: true, size: true, shouldRestorePosition: item => !('earlier' in item) }}
    onScrollBeginDrag={() => { hasInteracted.current = true; }}
    onLayout={event => {
      const viewportHeight = event.nativeEvent.layout.height;
      if (hasInteracted.current || viewportHeight <= 0 || positionedHeight.current === viewportHeight) return;
      positionedHeight.current = viewportHeight;
      const index = rows.findIndex(row => !('earlier' in row) && row.clientId === currentId);
      if (index >= 0) void ref.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    }}
    renderItem={({ item }) => {
      if ('earlier' in item) return (
        <>
          {model.hasOlder ? (
            <Pressable style={styles.earlier} accessibilityRole="button" testID="session.myQuestions.loadEarlier"
              disabled={model.loadingEarlier} accessibilityState={{ disabled: model.loadingEarlier, busy: model.loadingEarlier }}
              onPress={() => { hasInteracted.current = true; onLoadEarlier(); }}>
              <Text style={styles.actionText}>{t(model.loadingEarlier ? 'session.questions.loading' : 'session.questions.loadEarlier')}</Text>
            </Pressable>
          ) : null}
          {loadErrorText ? <Text style={styles.loadError} accessibilityRole="alert" testID="session.myQuestions.loadError">{loadErrorText}</Text> : null}
        </>
      );
      const current = item.clientId === currentId;
      const preview = item.preview || t('session.questions.attachments', { count: item.attachmentsOnly ?? 0 });
      const answerLabel = item.isAnswer ? t('session.questions.answeredQuestion') : undefined;
      const AttachmentIcon = item.attachmentKind === 'image' ? FileImage : File;
      const source = item.source;
      const sender = source?.agentSender;
      const authorName = item.responderName ?? source?.sharedAuthorName;
      const headings = sender ? [{
        label: agentSenderName(sender, t),
        Icon: sender.kind === 'lead' ? Crown : sender.kind === 'task' ? Forward : Bot,
      }] : source?.orcaCard ? [{ label: source.orcaCard.title, Icon: Bot }] : [
        ...(authorName ? [{ label: authorName, Icon: undefined }] : []),
        ...(source?.sourcePlugin ? [{ label: sourcePluginLabel(source.sourcePlugin), Icon: Ghost }]
          : source?.sessionOrigin ? [{ label: sessionOriginLabel(source.sessionOrigin),
            Icon: source.sessionOrigin.groupRequest || source.sessionOrigin.groupThread ? MessageSquare : Send }] : []),
        ...(source?.hookSource ? [{
          label: [item.imSenderName, imSourceHeaderTitle(source.hookSource.im, source.hookSource), source.hookSource.channelName].filter(Boolean).join(' · '),
          Icon: source.hookSource.im === 'telegram' && !source.hookSource.platformName ? Send : MessageSquare,
        }] : []),
      ];
      const previewRow = (
        <View style={styles.previewRow}>
          {item.attachmentKind ? <AttachmentIcon size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} accessible={false} /> : null}
          <Text numberOfLines={item.isOwn ? 2 : 1} style={styles.preview}>{preview}</Text>
        </View>
      );
      const ownBubble = item.isOwn ? (
        <View testID="session.questions.ownBubble" style={[styles.bubble, answerLabel && styles.answerBubble, bubble && { backgroundColor: bubble.background, borderColor: bubble.border }]}>
          {previewRow}
        </View>
      ) : null;
      return (
        <Pressable style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceElevated }]}
          accessibilityRole="button" accessibilityLabel={[...headings.map(heading => heading.label), answerLabel, preview].filter(Boolean).join(' · ')}
          accessibilityState={{ selected: current }}
          accessibilityHint={current ? t('session.questions.current') : undefined}
          testID={`session.myQuestions.row.${item.clientId}`} onPress={() => onJump(item.clientId)}>
          <View style={[styles.marker, current && { backgroundColor: colors.textPrimary }]} />
          {item.isOwn && !answerLabel ? ownBubble : <View style={styles.other}>
            {!item.isOwn && headings.length ? <View style={styles.source}>
              {headings.map(({ label, Icon }, index) => <View key={index} style={styles.source}>
                {Icon ? <Icon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} accessible={false} /> : null}
                <Text numberOfLines={1} style={styles.sourceText}>{label}</Text>
              </View>)}
            </View> : null}
            {answerLabel ? <Text style={styles.sourceText}>{answerLabel}</Text> : null}
            {ownBubble ?? previewRow}
          </View>}
          {current ? <Text style={styles.status}>{t('session.questions.current')}</Text> : null}
        </Pressable>
      );
    }}
  />;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  filter: { marginHorizontal: spacing.lg, marginBottom: spacing.sm },
  other: { flex: 1, minWidth: 0, gap: spacing.xs, paddingVertical: spacing.xs },
  source: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexShrink: 1, minWidth: 0 },
  sourceText: { flexShrink: 1, fontSize: typeScale.caption, lineHeight: lineHeight.caption, color: colors.textTertiary },
  previewRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexShrink: 1, minWidth: 0 },
  count: { textAlign: 'center', fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary, paddingBottom: spacing.sm },
  earlier: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  actionText: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium, color: colors.textPrimary },
  loadError: { textAlign: 'center', fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary, paddingHorizontal: spacing.lg, paddingBottom: spacing.sm },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xs },
  marker: { width: 2, alignSelf: 'stretch', borderRadius: radius.pill },
  bubble: { ...messageBubbleBase, ...userMessageBubble(colors), flexShrink: 1, alignSelf: 'center', maxWidth: undefined, minHeight: 44 - 2 * spacing.xs, flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.xs, paddingHorizontal: spacing.sm },
  answerBubble: { alignSelf: 'flex-start' },
  preview: { flexShrink: 1, minWidth: 0, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular, color: colors.textSecondary },
  status: { marginLeft: 'auto', fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary },
});
