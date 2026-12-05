import { useRef } from 'react';
import { FlatList, Pressable, StyleSheet, View, useWindowDimensions, type ScrollViewProps } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { messageBubbleBase, userMessageBubble } from './messageBubbleStyles';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import type { MyQuestion } from './myQuestions';

export interface MyQuestionsMenu {
  questions: readonly MyQuestion[];
  current(): string | undefined;
  hasOlder: boolean;
  loadingEarlier: boolean;
  onLoadEarlier(): void;
  onJump(clientId: string): void;
}

export function MyQuestionsCount({ count }: { count: number }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return <Text style={styles.count}>{t('session.myQuestions.count', { count })}</Text>;
}

type Row = MyQuestion | { earlier: true };
const EARLIER = { earlier: true } as const;

export function MyQuestionsList({ model, currentId, scrollProps }: {
  model: MyQuestionsMenu;
  currentId?: string;
  scrollProps: Pick<ScrollViewProps, 'style' | 'contentContainerStyle' | 'keyboardShouldPersistTaps' | 'testID'>;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { colors: bubble } = useUserBubbleAppearance();
  const { fontScale = 1 } = useWindowDimensions();
  const height = Math.max(64, 2 * lineHeight.bodySmall * fontScale + spacing.lg + spacing.sm);
  const rows: readonly Row[] = model.hasOlder ? [EARLIER, ...model.questions] : model.questions;
  const ref = useRef<FlatList<Row>>(null);
  const positionedHeight = useRef<number | undefined>(undefined);
  const hasInteracted = useRef(false);
  return <FlatList
    {...scrollProps}
    ref={ref}
    data={rows}
    keyExtractor={row => 'earlier' in row ? 'earlier' : row.clientId}
    getItemLayout={(_, index) => ({ length: height, offset: height * index, index })}
    maintainVisibleContentPosition={{ minIndexForVisible: model.hasOlder ? 1 : 0 }}
    onScrollBeginDrag={() => { hasInteracted.current = true; }}
    onLayout={event => {
      const viewportHeight = event.nativeEvent.layout.height;
      // SwiftUI may initially measure the RN host at the expanded detent.
      // Re-center on the actual viewport size until the reader takes over.
      if (hasInteracted.current || viewportHeight <= 0 || positionedHeight.current === viewportHeight) return;
      positionedHeight.current = viewportHeight;
      const index = rows.findIndex(row => !('earlier' in row) && row.clientId === currentId);
      if (index >= 0) ref.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    }}
    renderItem={({ item }) => {
      if ('earlier' in item) return (
        <Pressable style={[styles.earlier, { height }]} accessibilityRole="button"
          disabled={model.loadingEarlier} accessibilityState={{ disabled: model.loadingEarlier, busy: model.loadingEarlier }}
          onPress={() => { hasInteracted.current = true; model.onLoadEarlier(); }}>
          <Text style={styles.actionText}>{t(model.loadingEarlier ? 'session.myQuestions.loading' : 'session.myQuestions.loadEarlier')}</Text>
        </Pressable>
      );
      const current = item.clientId === currentId;
      const preview = item.preview || t('session.myQuestions.attachments', { count: item.attachmentsOnly ?? 0 });
      return (
        <Pressable style={({ pressed }) => [styles.row, { height }, pressed && { backgroundColor: colors.surfaceElevated }]}
          accessibilityRole="button" accessibilityLabel={preview}
          accessibilityState={{ selected: current }}
          accessibilityHint={current ? t('session.myQuestions.current') : undefined}
          testID={`session.myQuestions.row.${item.clientId}`} onPress={() => model.onJump(item.clientId)}>
          <View style={[styles.marker, current && { backgroundColor: colors.textPrimary }]} />
          <View style={[styles.bubble, bubble && { backgroundColor: bubble.background, borderColor: bubble.border }]}>
            <Text numberOfLines={2} style={styles.preview}>{preview}</Text>
          </View>
          {current ? <Text style={styles.status}>{t('session.myQuestions.current')}</Text> : null}
        </Pressable>
      );
    }}
  />;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  count: { textAlign: 'center', fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary, paddingBottom: spacing.sm },
  earlier: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  actionText: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium, color: colors.textPrimary },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  marker: { width: 2, alignSelf: 'stretch', marginVertical: spacing.sm, borderRadius: 1 },
  bubble: { ...messageBubbleBase, ...userMessageBubble(colors), flexShrink: 1, alignSelf: 'center', maxWidth: undefined, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm },
  preview: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular, color: colors.textSecondary },
  status: { marginLeft: 'auto', fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary },
});
