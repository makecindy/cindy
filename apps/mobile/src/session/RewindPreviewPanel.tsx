import { useLayoutEffect, useRef } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Text } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionGroup } from '@/components/MobilePrimitives';
import type { RewindPreviewState } from '@/session/rewindPreview';
import { buildRewindPreviewLayout, rewindPreviewMaxHeight } from '@/session/rewindPreviewLayout';
import { fontWeight, lineHeight, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { radius, spacing, typeScale } from '@/theme/tokens';

interface RewindPreviewPanelProps {
  state: RewindPreviewState;
  committing?: boolean;
  topOverlayHeight?: number;
  bottomOverlayHeight?: number;
  onCancel(): void;
  onConfirm(): void;
}

export function RewindPreviewPanel({
  state,
  committing,
  topOverlayHeight = 0,
  bottomOverlayHeight = 0,
  onCancel,
  onConfirm,
}: RewindPreviewPanelProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { height: screenHeight, width: screenWidth } = useWindowDimensions();
  const awaitingChoice = useRef<RewindPreviewState | null>(null);
  useLayoutEffect(() => {
    awaitingChoice.current = committing ? null : state;
    return () => { awaitingChoice.current = null; };
  }, [committing, state]);
  if (state.kind === 'idle') return null;

  const choose = (action: () => void) => {
    if (awaitingChoice.current !== state) return;
    awaitingChoice.current = null;
    action();
  };

  const canConfirm = state.kind === 'default' || state.kind === 'empty';
  const title = titleForState(state, t);
  const detail = detailForState(state, t);
  const fileCount = state.kind === 'default' ? state.filesChanged.length : 0;
  const layout = buildRewindPreviewLayout({
    fileCount,
    screenWidth,
  });
  const maxHeight = rewindPreviewMaxHeight({
    bottomOverlayHeight,
    screenHeight,
    topOverlayHeight,
  });

  return (
    <View
      style={[
        styles.container,
        {
          maxHeight,
          marginHorizontal: layout.containerMarginHorizontal,
          marginTop: Math.max(spacing.sm, topOverlayHeight + spacing.sm),
          padding: layout.containerPadding,
        },
      ]}
      testID="rewind.panel"
    >
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={styles.scroll}
      >
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text style={styles.title}>{title}</Text>
            {detail ? <Text style={styles.detail}>{detail}</Text> : null}
          </View>
          {state.kind === 'loading' ? <ActivityIndicator color={colors.textSecondary} /> : null}
        </View>

        {state.kind === 'default' ? (
          <View style={styles.fileList}>
            {state.filesChanged.slice(0, layout.visibleFileCount).map((file) => (
              <Text
                key={file}
                numberOfLines={1}
                selectable
                style={[styles.filePath, { minHeight: layout.fileRowMinHeight }]}
              >
                {file}
              </Text>
            ))}
            {state.filesChanged.length > layout.visibleFileCount ? (
              <Text style={styles.moreFiles}>{t('interaction.rewind.moreFiles', { count: state.filesChanged.length - layout.visibleFileCount })}</Text>
            ) : null}
            <Text style={styles.stats}>
              {t('interaction.rewind.stats', { count: state.filesChanged.length, insertions: state.insertions, deletions: state.deletions })}
            </Text>
          </View>
        ) : null}

        {canConfirm && state.queuedBatchMessages?.length ? (
          <View style={styles.fileList}>
            <Text style={styles.note}>{t('interaction.rewind.queuedBatchMessages')}</Text>
            {state.queuedBatchMessages.map((row, index) => (
              <Text key={row.clientId} selectable style={styles.filePath}>{index + 1}. {row.content || row.clientId}</Text>
            ))}
          </View>
        ) : null}
        {state.kind === 'empty' && state.note ? (
          <Text selectable style={styles.note}>{state.note}</Text>
        ) : null}

        {state.kind === 'error' ? (
          <ErrorNotice message={state.errorText} />
        ) : null}
        {state.kind !== 'loading' ? (
          <MainWindowActionGroup
            cancelAction={{
              accessibilityLabel: state.kind === 'error' ? t('interaction.rewind.gotIt') : t('interaction.rewind.cancelAccessibility'),
              label: state.kind === 'error' ? t('interaction.rewind.gotIt') : t('interaction.rewind.cancel'),
              disabled: committing,
              onPress: () => choose(onCancel),
              testID: state.kind === 'error' ? 'rewind.dismissButton' : 'rewind.cancelButton',
            }}
            primaryActions={canConfirm ? [{
              accessibilityLabel: t('interaction.rewind.confirm'),
              disabled: committing,
              label: committing ? t('interaction.rewind.confirming') : t('interaction.rewind.confirm'),
              onPress: () => choose(onConfirm),
              testID: 'rewind.confirmButton',
              tone: 'primary',
            }] : []}
            testID="rewind.actions"
          />
        ) : null}
      </ScrollView>
    </View>
  );
}

function titleForState(state: RewindPreviewState, t: TFunction): string {
  if (state.kind === 'loading') return t('interaction.rewind.titleLoading');
  if (state.kind === 'default') return t('interaction.rewind.titleDefault');
  if (state.kind === 'empty') return t('interaction.rewind.titleEmpty');
  return t('interaction.rewind.titleError');
}

function detailForState(state: RewindPreviewState, t: TFunction): string | null {
  if (state.kind === 'loading') return t('interaction.rewind.detailLoading');
  if (state.kind === 'default') return t('interaction.rewind.detailDefault');
  if (state.kind === 'empty') {
    return state.note ? t('interaction.rewind.detailConversationOnly') : t('interaction.rewind.detailEmpty');
  }
  return t('interaction.rewind.detailError');
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.borderStrong,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.md,
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    overflow: 'hidden',
    padding: spacing.md,
  },
  scroll: { flexShrink: 1, minHeight: 0 },
  scrollContent: { gap: spacing.md },
  header: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  headerText: { flex: 1, minWidth: 0 },
  title: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  detail: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, marginTop: 4 },
  fileList: { gap: spacing.xs },
  filePath: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.container,
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
  },
  moreFiles: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  stats: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  note: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  errorText: { color: colors.errorText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
