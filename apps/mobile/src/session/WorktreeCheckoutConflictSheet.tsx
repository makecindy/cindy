import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import {
  Archive,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  GitBranch,
  Info,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  monoFont,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { ContextSheetFooterButton } from './ContextSheet';
import { SheetModal } from './SheetModal';
import { SheetSurface } from './SheetSurface';
import type { ContextSheetSnap } from './contextSheetModel';
import type { MobileCheckoutController } from './useMobileCheckout';

export interface WorktreeCheckoutConflictSheetProps {
  checkout: MobileCheckoutController;
  heights: Record<ContextSheetSnap, number>;
  bottomInset: number;
  onUseWorktree?: (branch?: string) => void;
}

type CheckoutStrategyChoice = 'carry' | 'stash' | 'worktree';

function splitFilePath(file: string): { fileName: string; dirPath: string } {
  const normalized = file.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash < 0) return { fileName: normalized, dirPath: '' };
  return {
    fileName: normalized.slice(lastSlash + 1),
    dirPath: normalized.slice(0, lastSlash),
  };
}

/**
 * Mobile sheet for deciding how to handle uncommitted changes when switching
 * the main repository branch via `worktree:checkout`.
 */
export function WorktreeCheckoutConflictSheet({
  checkout,
  heights,
  bottomInset,
  onUseWorktree,
}: WorktreeCheckoutConflictSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { dialog, busy } = checkout;
  const lastDialogRef = useRef(dialog);
  if (dialog) lastDialogRef.current = dialog;
  const activeDialog = dialog ?? lastDialogRef.current;

  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const [strategy, setStrategy] = useState<CheckoutStrategyChoice>('carry');
  const [filesOpen, setFilesOpen] = useState(false);

  // Keep expanded height tight enough to show file preview + 3 strategy cards without half-screen dead space.
  const sheetHeights = useMemo(
    () => ({
      half: Math.min(heights.full, Math.round(heights.half * 1.06)),
      full: Math.min(heights.full, Math.round(heights.half * 1.28)),
    }),
    [heights.full, heights.half],
  );

  useEffect(() => {
    if (!dialog) return;
    setStrategy(dialog.status.carryAllowed ? 'carry' : 'stash');
    setFilesOpen(false);
    setSnap('half');
  }, [dialog]);

  useEffect(() => {
    if (!onUseWorktree && strategy === 'worktree') {
      setStrategy(dialog?.status.carryAllowed ? 'carry' : 'stash');
    }
  }, [dialog?.status.carryAllowed, onUseWorktree, strategy]);

  const targetBranch = activeDialog ? activeDialog.branch.replace(/^refs\/remotes\//, '') : '';
  const currentBranch = activeDialog?.status.current ?? '';
  const idleSessions = activeDialog ? activeDialog.status.sessions.filter((s) => !s.running) : [];
  const files = activeDialog?.status.files ?? [];
  const previewFiles = files.slice(0, 5);
  const extraFileCount = Math.max(0, files.length - previewFiles.length);

  const handleConfirm = () => {
    if (busy || !activeDialog) return;
    if (strategy === 'worktree') {
      if (!onUseWorktree) return;
      onUseWorktree(activeDialog.branch);
      checkout.usedWorktree();
      return;
    }
    void checkout.confirmSwitch(strategy === 'carry' ? 'carry' : 'stash');
  };

  return (
    <SheetModal
      backdropTestID="newSession.checkoutConflictSheet.backdrop"
      onBackdropPress={() => {
        if (!busy) checkout.closeDialog();
      }}
      onClosed={() => {
        if (!dialog) lastDialogRef.current = undefined;
      }}
      onRequestClose={() => {
        if (!busy) checkout.closeDialog();
      }}
      visible={Boolean(dialog)}
    >
      {activeDialog ? (
      <SheetSurface
        bottomInset={bottomInset}
        heights={sheetHeights}
        onClose={() => {
          if (!busy) checkout.closeDialog();
        }}
        onSnapChange={setSnap}
        snap={snap}
        testID="newSession.checkoutConflictSheet"
        title={t('session.checkout.title', { branch: targetBranch })}
        footer={
          <ContextSheetFooterButton
            busy={busy}
            disabled={busy}
            label={
              strategy === 'worktree'
                ? t('session.checkout.useWorktree')
                : t('session.checkout.confirmSwitch')
            }
            onPress={handleConfirm}
            testID="newSession.checkoutConflictConfirm"
          />
        }
      >
        <View style={styles.container}>
          {checkout.errorMessage ? (
            <ErrorNotice
              message={checkout.errorMessage}
              testID="newSession.checkoutConflictError"
            />
          ) : null}
          {/* Dirty files summary + collapsible list */}
          <View style={styles.summaryRow}>
            <Text style={styles.summaryText}>
              {t('session.checkout.dirtyDescription', {
                branch: currentBranch,
                count: files.length,
              })}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: filesOpen }}
              onPress={() => {
                setFilesOpen((v) => {
                  const next = !v;
                  setSnap(next ? 'full' : 'half');
                  return next;
                });
              }}
              hitSlop={10}
              style={({ pressed }) => [styles.toggleFilesBtn, pressed && styles.pressed]}
              testID="newSession.checkoutToggleFiles"
            >
              <Text style={styles.toggleFilesLabel}>
                {t(filesOpen ? 'session.checkout.hideFiles' : 'session.checkout.showFiles')}
              </Text>
              {filesOpen ? (
                <ChevronUp color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              ) : (
                <ChevronDown color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              )}
            </Pressable>
          </View>

          {filesOpen ? (
            <View
              style={styles.filesCard}
              testID="newSession.checkoutFilesList"
            >
              {previewFiles.map((file) => {
                const detail = activeDialog.status.fileDetails?.[file];
                const { fileName, dirPath } = splitFilePath(file);
                const metaLabel =
                  detail?.kind === 'new'
                    ? t('session.checkout.newFile')
                    : detail?.kind === 'deleted'
                      ? t('session.checkout.deletedFile')
                      : detail && (detail.added || detail.removed)
                        ? `+${detail.added ?? 0} -${detail.removed ?? 0}`
                        : '';
                return (
                  <View key={file} style={styles.fileRow}>
                    <View style={styles.fileIdentity}>
                      <Text style={styles.fileName} numberOfLines={1} ellipsizeMode="tail">
                        {fileName}
                      </Text>
                      {dirPath ? (
                        <Text style={styles.fileDir} numberOfLines={1} ellipsizeMode="head">
                          {dirPath}
                        </Text>
                      ) : null}
                    </View>
                    {metaLabel ? <Text style={styles.fileMeta}>{metaLabel}</Text> : null}
                  </View>
                );
              })}
              {extraFileCount > 0 ? (
                <Text style={styles.moreFiles}>
                  {t('session.checkout.moreFiles', { count: extraFileCount })}
                </Text>
              ) : null}
            </View>
          ) : null}

          {/* Strategy options */}
          <Text style={styles.questionHeading}>{t('session.checkout.question')}</Text>
          <View style={styles.options}>
            <StrategyOptionCard
              icon={<ArrowRight color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
              title={t('session.checkout.carry', { branch: targetBranch })}
              description={
                activeDialog.status.carryAllowed
                  ? t('session.checkout.carryDescription', { branch: targetBranch })
                  : t('session.checkout.carryConflict', { branch: targetBranch })
              }
              selected={strategy === 'carry'}
              disabled={!activeDialog.status.carryAllowed || busy}
              onPress={() => setStrategy('carry')}
              testID="newSession.checkoutStrategy.carry"
              styles={styles}
            />
            <StrategyOptionCard
              icon={<Archive color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
              title={t('session.checkout.stash')}
              description={t('session.checkout.stashDescription', {
                branch: targetBranch,
                current: currentBranch,
              })}
              selected={strategy === 'stash'}
              disabled={busy}
              onPress={() => setStrategy('stash')}
              testID="newSession.checkoutStrategy.stash"
              styles={styles}
            />
            {onUseWorktree ? (
              <StrategyOptionCard
                icon={<GitBranch color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
                title={t('session.checkout.useWorktree')}
                description={t('session.checkout.useWorktreeDescription', { branch: targetBranch })}
                selected={strategy === 'worktree'}
                disabled={busy}
                onPress={() => setStrategy('worktree')}
                testID="newSession.checkoutStrategy.worktree"
                styles={styles}
              />
            ) : null}
          </View>

          {idleSessions.length > 0 ? (
            <View style={styles.idleNotice}>
              <View style={styles.idleIconWrap}>
                <Info color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              </View>
              <Text style={styles.idleText}>
                {t(
                  idleSessions.length === 1
                    ? 'session.checkout.dialogSessions_one'
                    : 'session.checkout.dialogSessions',
                  {
                    name: idleSessions[0]?.name,
                    count: idleSessions.length,
                    branch: targetBranch,
                  },
                )}
              </Text>
            </View>
          ) : null}
        </View>
      </SheetSurface>
      ) : null}
    </SheetModal>
  );
}

function StrategyOptionCard({
  icon,
  title,
  description,
  selected,
  disabled,
  onPress,
  testID,
  styles,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, selected, disabled: disabled || undefined }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.optionCard,
        selected && styles.optionCardSelected,
        disabled && styles.disabled,
        pressed && !disabled && styles.pressed,
      ]}
      testID={testID}
    >
      <View style={styles.optionIcon}>{icon}</View>
      <View style={styles.optionBody}>
        <Text style={styles.optionTitle}>{title}</Text>
        <Text style={styles.optionDesc}>{description}</Text>
      </View>
      <View style={[styles.radioOuter, selected && styles.radioOuterSelected]}>
        {selected ? <View style={styles.radioInner} /> : null}
      </View>
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      gap: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: spacing.md,
    },
    summaryRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    summaryText: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    toggleFilesBtn: {
      flexShrink: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: spacing.xs,
    },
    toggleFilesLabel: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    filesCard: {
      gap: spacing.sm,
      borderRadius: radius.container,
      backgroundColor: colors.surfaceChip,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
    },
    questionHeading: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    fileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    fileIdentity: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
    },
    fileName: {
      color: colors.textPrimary,
      fontFamily: monoFont,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    fileDir: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    fileMeta: {
      flexShrink: 0,
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontVariant: ['tabular-nums'],
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    moreFiles: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    options: {
      gap: spacing.sm,
    },
    optionCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      padding: spacing.md,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceElevated,
      overflow: 'hidden',
    },
    optionCardSelected: {
      borderColor: colors.borderStrong,
      backgroundColor: colors.surfaceChip,
    },
    optionIcon: {
      width: 24,
      flexShrink: 0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    optionBody: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      gap: spacing.xs,
    },
    optionTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    optionDesc: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    radioOuter: {
      width: 20,
      height: 20,
      flexShrink: 0,
      borderRadius: radius.pill,
      borderWidth: 1.5,
      borderColor: colors.borderStrong,
      alignItems: 'center',
      justifyContent: 'center',
    },
    radioOuterSelected: {
      borderColor: colors.cta,
    },
    radioInner: {
      width: 10,
      height: 10,
      borderRadius: radius.pill,
      backgroundColor: colors.cta,
    },
    idleNotice: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
      paddingHorizontal: spacing.xs,
    },
    idleIconWrap: {
      paddingTop: (lineHeight.caption - iconSize.sm) / 2,
      flexShrink: 0,
    },
    idleText: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    disabled: {
      opacity: 0.45,
    },
    pressed: {
      opacity: 0.7,
    },
  });
