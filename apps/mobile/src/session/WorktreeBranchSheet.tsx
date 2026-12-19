import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import {
  AlertTriangle,
  Check,
  GitBranch,
  Info,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { FileBrowserSegmentedControl } from './FileBrowserSegmentedControl';
import { SheetModal } from './SheetModal';
import { SheetSurface } from './SheetSurface';
import type { ContextSheetSnap } from './contextSheetModel';
import type { MobileBranchSyncState } from './useMobileBranchSync';
import { displayWorktreeBranch, worktreeBranchGroups } from './worktreeBranchGroups';
import { formatMobileCheckoutError, type MobileCheckoutController } from './useMobileCheckout';

export interface WorktreeBranchSheetProps {
  visible: boolean;
  onClose: () => void;
  onClosed?: () => void;
  heights: Record<ContextSheetSnap, number>;
  snap: ContextSheetSnap;
  onSnapChange: (snap: ContextSheetSnap) => void;
  bottomInset: number;
  worktreeEnabled: boolean;
  creationMode?: {
    onDemand: boolean;
    disabled: boolean;
    hint: string;
    onChange: (onDemand: boolean) => void;
  };
  supportsCheckout?: boolean;
  activeBranch: string;
  remoteDefaultBranch?: string;
  remoteBranches?: readonly string[];
  branches: readonly string[];
  loading: boolean;
  failed: boolean;
  disabled?: boolean;
  canUseWorktree?: boolean;
  sync: MobileBranchSyncState;
  checkout: MobileCheckoutController;
  onRetryBranches: () => void;
  onSelectBranch: (branch: string) => void;
  onUseWorktree?: () => void;
}

function localBranchForOccupiedCheck(branch: string): string {
  return branch.startsWith('refs/remotes/')
    ? branch.replace(/^refs\/remotes\/[^/]+\//, '')
    : branch;
}

export function WorktreeBranchSheet({
  visible,
  onClose,
  onClosed,
  heights,
  snap,
  onSnapChange,
  bottomInset,
  worktreeEnabled,
  creationMode,
  supportsCheckout = true,
  activeBranch,
  remoteDefaultBranch,
  remoteBranches: fetchedBranches,
  branches,
  loading,
  failed,
  disabled,
  canUseWorktree,
  sync,
  checkout,
  onRetryBranches,
  onSelectBranch,
  onUseWorktree,
}: WorktreeBranchSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const screen = Platform.OS === 'android' ? Dimensions.get('screen') : null;
  const androidTablet = Boolean(screen && Math.min(screen.width, screen.height) >= 600);

  const { count, hasRemote, remoteBranches, localBranches } = useMemo(
    () => worktreeBranchGroups(branches, remoteDefaultBranch, fetchedBranches, query),
    [branches, remoteDefaultBranch, fetchedBranches, query],
  );

  const checkoutStatus = !worktreeEnabled ? checkout.status : undefined;
  const occupiedSet = useMemo(
    () => new Set(checkoutStatus?.occupied ?? []),
    [checkoutStatus?.occupied],
  );
  const runningSessions = checkoutStatus?.sessions.filter((s) => s.running) ?? [];
  const checkoutRunningBlocked = checkoutStatus?.blocked === 'busy' && runningSessions.length > 0;
  const checkoutIdleCount =
    !checkoutStatus?.blocked && checkoutStatus?.sessions.length
      ? checkoutStatus.sessions.length
      : 0;
  const optionBlocked = !worktreeEnabled
    && (checkoutStatus?.blocked === 'busy' || checkoutStatus?.blocked === 'operation');
  const checkoutBlockedMessage = !worktreeEnabled
    && !checkout.errorMessage
    && !checkoutRunningBlocked
    && (checkoutStatus?.blocked === 'operation' || checkoutStatus?.blocked === 'busy')
    ? formatMobileCheckoutError(t, checkoutStatus.blocked, checkoutStatus)
    : null;
  const checkoutBannerError = checkout.errorMessage ?? checkoutBlockedMessage;

  const showSearch = (!loading && !failed && (count > 6 || query.length > 0))
    || (visible && androidTablet && (searchFocused || query.length > 0));

  const handleClose = () => {
    setQuery('');
    setSearchFocused(false);
    onClose();
  };

  useEffect(() => {
    if (!visible) {
      setQuery('');
      setSearchFocused(false);
    }
  }, [visible]);

  const title = creationMode
    ? t('session.new.branchAndWorkspace')
    : worktreeEnabled || !supportsCheckout
      ? t('session.new.worktreeSourceBranch')
      : t('session.checkout.switchBranchTitle');

  const showSyncCard = !sync.unsupported && Boolean(activeBranch) && activeBranch !== 'HEAD';
  const syncButtonDisabled = Boolean(sync.disabled || checkout.busy || disabled);

  return (
    <SheetModal
      backdropTestID="newSession.worktreeBranchSheet.backdrop"
      keyboardAvoiding
      nativePresentation
      onBackdropPress={handleClose}
      onClosed={onClosed}
      onRequestClose={handleClose}
      visible={visible}
    >
      <SheetSurface
        bottomInset={bottomInset}
        heights={heights}
        onClose={handleClose}
        onSnapChange={onSnapChange}
        snap={snap}
        testID="newSession.worktreeBranchSheet"
        title={title}
      >
        <View style={styles.container}>
          {showSyncCard ? (
            <View style={styles.syncCard} testID="newSession.worktreeBranchSyncCard">
              <View style={styles.syncInfo}>
                <View style={styles.syncTitleRow}>
                  <GitBranch
                    color={colors.textSecondary}
                    size={iconSize.sm}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text style={styles.syncBranchName} numberOfLines={1}>
                    {displayWorktreeBranch(activeBranch)}
                  </Text>
                </View>
                <Text
                  style={sync.error ? styles.syncErrorText : styles.syncMetaText}
                  numberOfLines={2}
                  testID="newSession.worktreeBranchSyncStatus"
                >
                  {sync.busy
                    ? sync.hint
                    : sync.resultNotice
                      ? sync.resultNotice
                      : sync.error
                        ? sync.error
                        : sync.details || sync.hint}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={sync.busy ? t('session.branchSync.syncingShort') : t('session.branchSync.syncButton')}
                accessibilityState={{ busy: Boolean(sync.busy), disabled: syncButtonDisabled || undefined }}
                disabled={syncButtonDisabled}
                onPress={() => void sync.sync()}
                hitSlop={6}
                style={({ pressed }) => [
                  styles.syncButton,
                  syncButtonDisabled && styles.disabled,
                  pressed && styles.pressed,
                ]}
                testID="newSession.worktreeBranchSyncButton"
              >
                {sync.busy ? (
                  <ActivityIndicator color={colors.textPrimary} size="small" />
                ) : (
                  <RefreshCw
                    color={colors.textPrimary}
                    size={iconSize.xs}
                    strokeWidth={iconStroke.regular}
                  />
                )}
                <Text style={styles.syncButtonLabel}>
                  {sync.busy ? t('session.branchSync.syncingShort') : t('session.branchSync.syncButton')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {creationMode ? (
            <View style={styles.noticeStack}>
              <Text style={styles.groupLabel}>{t('session.new.worktreeShortLabel')}</Text>
              <FileBrowserSegmentedControl
                accessibilityLabel={t('session.new.worktreeShortLabel')}
                disabled={creationMode.disabled}
                value={creationMode.onDemand ? 'on-demand' : 'immediate'}
                onChange={(mode) => creationMode.onChange(mode === 'on-demand')}
                options={[
                  { value: 'on-demand', label: t('session.new.isolateOnDemand'), testID: 'newSession.worktreeOnDemand' },
                  { value: 'immediate', label: t('session.new.isolateNow'), testID: 'newSession.worktreeImmediate' },
                ]}
                testID="newSession.worktreeMode"
              />
              <Text style={styles.syncMetaText}>{creationMode.hint}</Text>
            </View>
          ) : null}

          {!worktreeEnabled && checkout.notice ? (
            <View style={styles.noticeCard} testID="newSession.checkoutNotice">
              <View style={styles.noticeIconWrap}>
                <Info color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              </View>
              <View style={styles.noticeBody}>
                <Text style={styles.noticeSubtext}>{checkout.notice.message}</Text>
                {checkout.notice.undoReceiptId ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('session.checkout.undo')}
                    disabled={checkout.busy}
                    onPress={() => void checkout.undo(checkout.notice!.undoReceiptId!)}
                    hitSlop={6}
                    style={({ pressed }) => [
                      styles.pillButton,
                      styles.inlineAction,
                      checkout.busy && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    testID="newSession.checkoutUndoButton"
                  >
                    <RotateCcw color={colors.textPrimary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                    <Text style={styles.pillButtonLabel}>{t('session.checkout.undo')}</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}

          {!worktreeEnabled && checkoutBannerError ? (
            <ErrorNotice
              message={checkoutBannerError}
              testID="newSession.checkoutErrorNotice"
            />
          ) : null}

          {!worktreeEnabled && checkoutStatus?.stashes.length ? (
            <View style={styles.noticeStack}>
              {checkoutStatus.stashes.map((stash) => (
                <View key={stash.id} style={styles.noticeCardCompact} testID="newSession.checkoutStashRow">
                  <Info color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  <Text style={styles.noticeText} numberOfLines={2}>
                    {t('session.checkout.savedChanges', { branch: stash.branch })}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('session.checkout.restore')}
                    disabled={checkout.busy || !!checkoutStatus.blocked || checkoutStatus.files.length > 0}
                    onPress={() => void checkout.restoreStash(stash.id)}
                    hitSlop={6}
                    style={({ pressed }) => [
                      styles.pillButton,
                      (checkout.busy || !!checkoutStatus.blocked || checkoutStatus.files.length > 0) && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    testID="newSession.checkoutRestoreStashButton"
                  >
                    <Text style={styles.pillButtonLabel}>{t('session.checkout.restore')}</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}

          {!worktreeEnabled && checkoutRunningBlocked ? (
            <View style={styles.noticeCard} testID="newSession.checkoutRunningNotice">
              <View style={styles.noticeIconWrap}>
                <AlertTriangle color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              </View>
              <View style={styles.noticeBody}>
                <Text style={styles.noticeTitle}>
                  {t(
                    runningSessions.length === 1
                      ? 'session.checkout.runningTitle_one'
                      : 'session.checkout.runningTitle',
                    { count: runningSessions.length, name: runningSessions[0]?.name },
                  )}
                </Text>
                <Text style={styles.noticeSubtext}>
                  {t(
                    canUseWorktree
                      ? runningSessions.length === 1
                        ? 'session.checkout.runningWithWorktree_one'
                        : 'session.checkout.runningWithWorktree'
                      : runningSessions.length === 1
                        ? 'session.checkout.runningWait_one'
                        : 'session.checkout.runningWait',
                    { count: runningSessions.length, name: runningSessions[0]?.name },
                  )}
                </Text>
                {canUseWorktree && onUseWorktree ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('session.checkout.startWorktree')}
                    onPress={() => {
                      onUseWorktree();
                      handleClose();
                    }}
                    hitSlop={6}
                    style={({ pressed }) => [styles.pillButton, styles.inlineAction, pressed && styles.pressed]}
                    testID="newSession.checkoutUseWorktreeButton"
                  >
                    <Text style={styles.pillButtonLabel}>{t('session.checkout.startWorktree')}</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : !worktreeEnabled && checkoutIdleCount > 0 ? (
            <View style={styles.idleNoticeStrip} testID="newSession.checkoutIdleNotice">
              <Info color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              <Text style={styles.idleNoticeText} numberOfLines={2}>
                {t(
                  checkoutIdleCount === 1
                    ? 'session.checkout.idleSessions_one'
                    : 'session.checkout.idleSessions',
                  {
                    count: checkoutIdleCount,
                    name: checkoutStatus?.sessions[0]?.name ?? '',
                  },
                )}
              </Text>
              {canUseWorktree && onUseWorktree ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('session.checkout.useWorktree')}
                  onPress={() => {
                    onUseWorktree();
                    handleClose();
                  }}
                  hitSlop={10}
                  style={({ pressed }) => [styles.inlineLinkBtn, pressed && styles.pressed]}
                  testID="newSession.checkoutUseWorktreeButton"
                >
                  <Text style={styles.inlineLinkLabel}>{t('session.checkout.useWorktree')}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {showSearch ? (
            <View style={styles.searchBar}>
              <Search color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              <TextInput
                accessibilityLabel={t('session.branchSync.searchPlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('session.branchSync.searchPlaceholder')}
                placeholderTextColor={colors.textPlaceholder}
                returnKeyType="search"
                style={styles.searchInput}
                testID="newSession.worktreeBranchSearch"
                value={query}
                onChangeText={setQuery}
                onFocus={androidTablet ? () => setSearchFocused(true) : undefined}
                onBlur={androidTablet ? () => setSearchFocused(false) : undefined}
              />
              {query.length > 0 ? (
                <Pressable
                  accessibilityLabel={t('shared.clear')}
                  accessibilityRole="button"
                  hitSlop={14}
                  onPress={() => setQuery('')}
                >
                  <X color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {loading ? (
            <View style={styles.statusRow}>
              <ActivityIndicator color={colors.textSecondary} size="small" />
              <Text style={styles.statusText}>{t('session.new.worktreeBranchesLoading')}</Text>
            </View>
          ) : failed || count === 0 ? (
            <Pressable
              accessibilityLabel={t('session.new.worktreeBranchesRetry')}
              accessibilityRole="button"
              onPress={onRetryBranches}
              style={({ pressed }) => [styles.statusRow, pressed && styles.pressed]}
              testID="newSession.worktreeBranchSheet.retry"
            >
              <Text style={styles.statusText}>{t('session.new.worktreeBranchesRetry')}</Text>
            </Pressable>
          ) : remoteBranches.length + localBranches.length === 0 ? (
            <View style={styles.statusRow}>
              <Text style={styles.statusText}>{t('session.branchSync.noMatch')}</Text>
            </View>
          ) : (
            <View style={styles.list}>
              {remoteBranches.length > 0 ? (
                <View style={styles.group}>
                  <Text style={styles.groupLabel}>{t('session.branchSync.remoteGroup')}</Text>
                  {remoteBranches.map((branch) => {
                    const label = displayWorktreeBranch(branch);
                    const selected = branch === activeBranch;
                    const occupied = !worktreeEnabled && !selected && occupiedSet.has(localBranchForOccupiedCheck(branch));
                    const rowDisabled = Boolean(disabled || checkout.busy || (!selected && (optionBlocked || occupied)));
                    return (
                      <BranchOptionRow
                        key={branch}
                        label={label}
                        details={occupied ? t('session.checkout.errors.occupied', { branch: label }) : undefined}
                        selected={selected}
                        disabled={rowDisabled}
                        onPress={() => {
                          if (!rowDisabled) {
                            onSelectBranch(branch);
                            setQuery('');
                          }
                        }}
                        styles={styles}
                        colors={colors}
                      />
                    );
                  })}
                </View>
              ) : null}

              {localBranches.length > 0 ? (
                <View style={styles.group}>
                  {hasRemote ? (
                    <Text style={styles.groupLabel}>{t('session.branchSync.localGroup')}</Text>
                  ) : null}
                  {localBranches.map((branch) => {
                    const selected = branch === activeBranch;
                    const occupied = !worktreeEnabled && !selected && occupiedSet.has(localBranchForOccupiedCheck(branch));
                    const rowDisabled = Boolean(disabled || checkout.busy || (!selected && (optionBlocked || occupied)));
                    return (
                      <BranchOptionRow
                        key={branch}
                        label={branch}
                        details={occupied ? t('session.checkout.errors.occupied', { branch }) : undefined}
                        selected={selected}
                        disabled={rowDisabled}
                        running={selected && checkoutRunningBlocked}
                        onPress={() => {
                          if (!rowDisabled) {
                            onSelectBranch(branch);
                            setQuery('');
                          }
                        }}
                        styles={styles}
                        colors={colors}
                      />
                    );
                  })}
                </View>
              ) : null}
            </View>
          )}
        </View>
      </SheetSurface>
    </SheetModal>
  );
}

function BranchOptionRow({
  label,
  details,
  selected,
  disabled,
  running,
  onPress,
  styles,
  colors,
}: {
  label: string;
  details?: string;
  selected: boolean;
  disabled: boolean;
  running?: boolean;
  onPress: () => void;
  styles: ReturnType<typeof makeStyles>;
  colors: ThemeColors;
}) {
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityLabel={[label, running ? t('session.checkout.running') : undefined, details].filter(Boolean).join(', ')}
      accessibilityRole="button"
      accessibilityState={{ selected, disabled: disabled || undefined }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.branchRow,
        selected && styles.branchRowSelected,
        disabled && styles.disabled,
        pressed && !disabled && styles.pressed,
      ]}
      testID="newSession.worktreeBranchSheet.option"
    >
      <View style={styles.branchRowMain}>
        <View style={styles.branchRowTop}>
          <Text style={styles.branchRowLabel} numberOfLines={1}>
            {label}
          </Text>
          {running ? (
            <Text style={styles.runningTag} numberOfLines={1}>
              {t('session.checkout.running')}
            </Text>
          ) : null}
        </View>
        {details ? (
          <Text style={styles.branchRowDetails} numberOfLines={2}>
            {details}
          </Text>
        ) : null}
      </View>
      {selected ? (
        <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.medium} />
      ) : null}
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      gap: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: spacing.lg,
    },
    syncCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      padding: spacing.md,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceChip,
      overflow: 'hidden',
    },
    syncInfo: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      gap: spacing.xs,
    },
    syncTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    syncBranchName: {
      flex: 1,
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    syncMetaText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    syncErrorText: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    syncButton: {
      flexShrink: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      minHeight: 36,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceElevated,
    },
    syncButtonLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    noticeStack: {
      gap: spacing.xs,
    },
    noticeCard: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceElevated,
      overflow: 'hidden',
    },
    noticeCardCompact: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceElevated,
      overflow: 'hidden',
    },
    idleNoticeStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.xs,
      paddingVertical: spacing.xs / 2,
    },
    idleNoticeText: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    inlineLinkBtn: {
      flexShrink: 0,
      paddingVertical: spacing.xs,
      paddingHorizontal: spacing.xs,
    },
    inlineLinkLabel: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    noticeIconWrap: {
      paddingTop: (lineHeight.caption - iconSize.sm) / 2,
      flexShrink: 0,
    },
    noticeBody: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      gap: spacing.xs,
    },
    noticeTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    noticeText: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    noticeSubtext: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    inlineAction: {
      alignSelf: 'flex-start',
      marginTop: spacing.xs,
    },
    pillButton: {
      flexShrink: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      minHeight: 32,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceChip,
    },
    pillButtonLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    searchBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: 40,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceChip,
    },
    searchInput: {
      flex: 1,
      minWidth: 0,
      paddingVertical: spacing.xs,
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xl,
    },
    statusText: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    list: {
      gap: spacing.md,
    },
    group: {
      gap: spacing.xs,
    },
    groupLabel: {
      paddingHorizontal: spacing.md,
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
    },
    branchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: 48,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.container,
    },
    branchRowSelected: {
      backgroundColor: colors.surfaceChip,
    },
    branchRowMain: {
      flex: 1,
      minWidth: 0,
      gap: spacing.xs,
    },
    branchRowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    branchRowLabel: {
      flex: 1,
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    branchRowDetails: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    runningTag: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    disabled: {
      opacity: 0.5,
    },
    pressed: {
      opacity: 0.7,
    },
  });
