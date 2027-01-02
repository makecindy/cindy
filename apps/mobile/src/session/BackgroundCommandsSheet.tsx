import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronDown, ChevronUp, Square, SquareTerminal } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { SessionDetailsNative } from './SessionDetailsNative';
import { SheetModal } from './SheetModal';
import { SheetSurface } from './SheetSurface';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from './contextSheetModel';
import { outputUnavailableMessageKey, tailOutputLines } from './backgroundCommands';
import {
  useBackgroundCommandsPanel,
  type BackgroundCommandRow,
  type BackgroundCommandsPanel,
  type BackgroundCommandsPanelInput,
} from './useBackgroundCommandsPanel';
import {
  fontWeight, iconSize, iconStroke, lineHeight, monoFont, radius, spacing, typeScale,
  useTheme, useThemedStyles, type ThemeColors,
} from '@/theme';

export interface BackgroundCommandsSheetProps extends BackgroundCommandsPanelInput {
  onClose(): void;
}

export function BackgroundCommandsSheet({ onClose, ...input }: BackgroundCommandsSheetProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const heights = useMemo(() => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height }), [height, insets.top]);
  const panel = useBackgroundCommandsPanel(input);
  useEffect(() => { if (input.visible) setSnap('half'); }, [input.visible]);
  const title = t('session.backgroundCommands.title');
  const content = <BackgroundCommandsContent panel={panel} failure={input.failure} refresh={input.refresh} />;
  return Platform.OS === 'ios'
    ? <SessionDetailsNative visible={input.visible} title={title} backLabel={t('shared.back')} onClose={onClose}>{content}</SessionDetailsNative>
    : <SheetModal nativePresentation visible={input.visible} onBackdropPress={onClose} onRequestClose={onClose}>
        <SheetSurface title={title} onClose={onClose} heights={heights} snap={snap} onSnapChange={setSnap}
          bottomInset={insets.bottom} testID="session.backgroundCommands.sheet">{content}</SheetSurface>
      </SheetModal>;
}

function BackgroundCommandsContent({ panel, failure, refresh }: {
  panel: BackgroundCommandsPanel;
  failure: BackgroundCommandsPanelInput['failure'];
  refresh: BackgroundCommandsPanelInput['refresh'];
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  if (failure) {
    return (
      <View style={styles.content} testID="session.backgroundCommands.failure">
        <Text style={styles.notice}>{t(`session.backgroundCommands.failure.${failure}`)}</Text>
        {failure !== 'unreachable' ? null : (
          <MainWindowActionButton action={{
            label: t('session.screen.retry'), testID: 'session.backgroundCommands.retry', onPress: () => { void refresh(); },
          }} />
        )}
      </View>
    );
  }
  const showStopAll = panel.canStop && panel.runningCount >= 2;
  return (
    <View style={styles.content}>
      <View style={styles.summary}>
        <Text style={styles.summaryText} testID="session.backgroundCommands.summary">
          {panel.runningCount > 0 ? t('session.backgroundCommands.runningCount', { count: panel.runningCount }) : t('session.backgroundCommands.empty')}
        </Text>
        {showStopAll ? (
          <MainWindowActionButton density="compact" action={{
            label: t('session.backgroundCommands.stopAll'), testID: 'session.backgroundCommands.stopAll',
            busy: panel.stoppingAll, disabled: panel.stoppingAll, onPress: panel.stopAll,
          }} />
        ) : null}
      </View>
      {panel.rows.map(row => <CommandRow key={row.command.taskId} row={row} panel={panel} />)}
      {panel.canStop ? null : <Text style={styles.notice}>{t('session.backgroundCommands.viewOnly')}</Text>}
    </View>
  );
}

function CommandRow({ row, panel }: { row: BackgroundCommandRow; panel: BackgroundCommandsPanel }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { command } = row;
  const title = command.title ?? t('session.backgroundCommands.untitled');
  const taskId = command.taskId;
  const single = panel.rows.length === 1;
  const Chevron = row.expanded ? ChevronUp : ChevronDown;
  const meta = [
    command.service ? t('session.backgroundCommands.service') : null,
    row.ended ? t('session.backgroundCommands.ended') : null,
  ].filter((part): part is string => part !== null).join(' · ');
  return (
    <View style={styles.row} testID={`session.backgroundCommands.row.${taskId}`}>
      <View style={styles.rowHeader}>
        <Pressable
          accessibilityLabel={title}
          accessibilityRole="button"
          accessibilityState={{ expanded: row.expanded, disabled: single }}
          disabled={single}
          onPress={() => panel.toggle(taskId)}
          style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
          testID={`session.backgroundCommands.toggle.${taskId}`}
        >
          <View style={[styles.glyph, row.ended && styles.glyphEnded]}>
            <SquareTerminal color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          </View>
          <View style={styles.rowText}>
            <Text numberOfLines={2} style={[styles.rowTitle, row.ended && styles.rowTitleEnded]}>{title}</Text>
            {meta ? <Text numberOfLines={1} style={styles.rowMeta}>{meta}</Text> : null}
          </View>
          {single ? null : <Chevron color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
        </Pressable>
        {panel.canStop && !row.ended ? (
          <Pressable
            accessibilityLabel={t('session.backgroundCommands.stopItem', { title })}
            accessibilityRole="button"
            accessibilityState={{ busy: row.stopping, disabled: row.stopping }}
            disabled={row.stopping}
            onPress={() => panel.stop(taskId)}
            style={({ pressed }) => [styles.stopButton, pressed && styles.pressed, row.stopping && styles.disabled]}
            testID={`session.backgroundCommands.stop.${taskId}`}
          >
            {row.stopping
              ? <ActivityIndicator color={colors.textSecondary} size="small" />
              : <Square color={colors.textPrimary} fill={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
          </Pressable>
        ) : null}
      </View>
      {row.notice ? (
        <Text style={[styles.rowNotice, row.notice !== 'stopPending' && styles.rowNoticeError]} testID={`session.backgroundCommands.notice.${taskId}`}>
          {t(`session.backgroundCommands.${row.notice}`)}
        </Text>
      ) : null}
      {row.expanded ? <CommandOutput row={row} /> : null}
    </View>
  );
}

function CommandOutput({ row }: { row: BackgroundCommandRow }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { output } = row;
  const testID = `session.backgroundCommands.output.${row.command.taskId}`;
  if (!output) {
    return <View style={styles.outputStatus} testID={testID}><ActivityIndicator size="small" /></View>;
  }
  if (!output.ok) {
    return <Text style={styles.outputNotice} testID={testID}>{t(outputUnavailableMessageKey(output, row.ended))}</Text>;
  }
  const lines = tailOutputLines(output.text);
  if (lines.length === 0) {
    return <Text style={styles.outputNotice} testID={testID}>{t('session.backgroundCommands.noOutput')}</Text>;
  }
  return (
    <View style={styles.outputBlock} testID={testID}>
      <Text selectable style={styles.outputText}>{lines.join('\n')}</Text>
    </View>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    content: { gap: spacing.md, paddingHorizontal: spacing.md },
    disabled: { opacity: 0.4 },
    glyph: {
      alignItems: 'center', backgroundColor: colors.surfaceChip, borderRadius: radius.control,
      height: 32, justifyContent: 'center', width: 32,
    },
    glyphEnded: { opacity: 0.6 },
    notice: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
    outputBlock: {
      backgroundColor: colors.chatCodeSurface, borderColor: colors.chatCodeBorder, borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth, marginBottom: spacing.sm, marginHorizontal: spacing.md, padding: spacing.md,
    },
    outputNotice: {
      color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption,
      marginBottom: spacing.sm, marginHorizontal: spacing.md,
    },
    outputStatus: { alignItems: 'flex-start', marginBottom: spacing.sm, marginHorizontal: spacing.md },
    outputText: { color: colors.textSecondary, fontFamily: monoFont, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
    pressed: { opacity: 0.7 },
    row: {
      backgroundColor: colors.surfaceListRow, borderColor: colors.border, borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth, gap: spacing.sm, overflow: 'hidden', paddingBottom: spacing.xs,
    },
    rowHeader: { alignItems: 'center', flexDirection: 'row' },
    rowMain: {
      alignItems: 'center', flex: 1, flexDirection: 'row', gap: spacing.md, minHeight: 56,
      minWidth: 0, paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    },
    rowMeta: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
    rowNotice: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, paddingHorizontal: spacing.md },
    rowNoticeError: { color: colors.destructive },
    rowText: { flex: 1, minWidth: 0 },
    rowTitle: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
    rowTitleEnded: { color: colors.textTertiary },
    stopButton: { alignItems: 'center', height: 44, justifyContent: 'center', marginRight: spacing.xs, width: 44 },
    summary: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', minHeight: 38 },
    summaryText: {
      color: colors.textSecondary, flexShrink: 1, fontSize: typeScale.footnote, fontVariant: ['tabular-nums'],
      lineHeight: lineHeight.caption,
    },
  });
}
