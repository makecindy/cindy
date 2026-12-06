import { useEffect, useMemo, useRef, useState } from 'react';
import { PlatformColor } from 'react-native';
import {
  Button,
  HStack,
  Image,
  ProgressView,
  Spacer,
  Text,
  TextField,
  VStack,
  useNativeState,
  type TextFieldRef,
} from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  autocorrectionDisabled,
  background,
  buttonBorderShape,
  buttonStyle,
  contentShape,
  controlSize,
  disabled as disableModifier,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  listRowInsets,
  onSubmit,
  padding,
  shapes,
  submitLabel,
  textFieldStyle,
  textInputAutocapitalization,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { iconSize, radius, spacing, useTheme } from '@/theme';
import { ComposerSheet } from './ComposerSheet';
import { ComposerNativeRow } from './ComposerNativeRow';
import { ComposerNativeSection as Section } from './ComposerNativeSection';
import { ComposerSectionSettingsHeader } from './composerSectionHeader';
import { formatMobileCheckoutError } from './useMobileCheckout';
import type { WorktreeBranchSheetProps } from './WorktreeBranchSheet';

const ROW_INSETS = [listRowInsets({ top: 0, bottom: 0, leading: spacing.lg, trailing: spacing.lg })];
const MULTILINE_ROW_INSETS = [listRowInsets({ top: spacing.sm, bottom: spacing.sm, leading: spacing.lg, trailing: spacing.lg })];

function displayBranchName(branch: string, remoteDefaultBranch?: string): string {
  return branch === remoteDefaultBranch ? branch.replace(/^refs\/remotes\//, '') : branch;
}

function localBranchForOccupiedCheck(branch: string): string {
  return branch.startsWith('refs/remotes/')
    ? branch.replace(/^refs\/remotes\/[^/]+\//, '')
    : branch;
}

/**
 * Native iOS SwiftUI sheet for selecting a worktree source branch or switching
 * the main repository branch, with inline branch sync, stash recovery, and
 * checkout status feedback.
 */
export function WorktreeBranchSheet({
  visible,
  onClose,
  onClosed,
  worktreeEnabled,
  supportsCheckout = true,
  activeBranch,
  remoteDefaultBranch,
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
  const [query, setQuery] = useState('');
  const [expandedForSearch, setExpandedForSearch] = useState(false);
  const nativeQuery = useNativeState('');
  const searchInputRef = useRef<TextFieldRef>(null);

  useEffect(() => {
    if (!visible) {
      if (query) {
        setQuery('');
        nativeQuery.set('');
      }
      if (expandedForSearch) setExpandedForSearch(false);
    }
  }, [expandedForSearch, nativeQuery, query, visible]);

  const allBranches = useMemo(
    () => (remoteDefaultBranch ? [remoteDefaultBranch, ...branches] : [...branches]),
    [branches, remoteDefaultBranch],
  );
  const normalizedQuery = query.trim().toLowerCase();
  const visibleBranches = useMemo(() => {
    if (!normalizedQuery) return allBranches;
    return allBranches.filter((b) =>
      displayBranchName(b, remoteDefaultBranch).toLowerCase().includes(normalizedQuery),
    );
  }, [allBranches, normalizedQuery, remoteDefaultBranch]);

  const remoteBranches = useMemo(
    () => (remoteDefaultBranch ? visibleBranches.filter((b) => b === remoteDefaultBranch) : []),
    [remoteDefaultBranch, visibleBranches],
  );
  const localBranches = useMemo(
    () => visibleBranches.filter((b) => b !== remoteDefaultBranch),
    [remoteDefaultBranch, visibleBranches],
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

  const handleClose = () => {
    setQuery('');
    setExpandedForSearch(false);
    nativeQuery.set('');
    onClose();
  };

  const title = worktreeEnabled || !supportsCheckout
    ? t('session.new.worktreeSourceBranch')
    : t('session.checkout.switchBranchTitle');

  const showSyncCard = !sync.unsupported && Boolean(activeBranch) && activeBranch !== 'HEAD';
  const showSearch = !loading && !failed && (allBranches.length > 6 || query.length > 0);
  const syncButtonDisabled = Boolean(sync.disabled || checkout.busy || disabled);

  const syncSubtitle = sync.busy
    ? sync.hint
    : sync.resultNotice
      ? sync.resultNotice
      : sync.error
        ? sync.error
        : sync.details || sync.hint;

  const idleFooterText = !worktreeEnabled && !checkoutRunningBlocked && checkoutIdleCount > 0
    ? t(
        checkoutIdleCount === 1
          ? 'session.checkout.idleSessions_one'
          : 'session.checkout.idleSessions',
        {
          count: checkoutIdleCount,
          name: checkoutStatus?.sessions[0]?.name ?? '',
        },
      )
    : undefined;

  return (
    <ComposerSheet
      visible={visible}
      initialSnap={expandedForSearch || query.length > 0 ? 'full' : 'half'}
      onClose={handleClose}
      onClosed={onClosed}
      title={title}
      testID="newSession.worktreeBranchSheet"
      nativeContent
      nativeHeader={showSearch ? (
        <VStack
          modifiers={[
            fixedSize({ horizontal: false, vertical: true }),
            padding({
              horizontal: spacing.lg + spacing.xs,
              bottom: spacing.sm,
            }),
          ]}
        >
          <HStack
            spacing={spacing.sm}
            modifiers={[
              padding({ leading: spacing.md, trailing: query.length > 0 ? 0 : spacing.md }),
              frame({ height: 44 }),
              background(
                PlatformColor('tertiarySystemFill'),
                shapes.roundedRectangle({ cornerRadius: radius.control }),
              ),
            ]}
          >
            <Image
              systemName="magnifyingglass"
              size={iconSize.sm}
              modifiers={[foregroundStyle(colors.textSecondary)]}
            />
            <TextField
              ref={searchInputRef}
              text={nativeQuery}
              placeholder={t('session.branchSync.searchPlaceholder')}
              onTextChange={(next) => {
                setQuery(next);
                if (next.length > 0) setExpandedForSearch(true);
              }}
              onFocusChange={(focused) => {
                if (focused) setExpandedForSearch(true);
              }}
              testID="newSession.worktreeBranchSearch"
              modifiers={[
                frame({ maxWidth: Infinity, minHeight: 44 }),
                textFieldStyle('plain'),
                font({ textStyle: 'body' }),
                foregroundStyle(colors.textPrimary),
                submitLabel('search'),
                onSubmit(() => void searchInputRef.current?.blur()),
                autocorrectionDisabled(true),
                textInputAutocapitalization('never'),
                accessibilityLabel(t('session.branchSync.searchPlaceholder')),
              ]}
            >
              <TextField.Placeholder>
                <Text modifiers={[foregroundStyle(colors.textPlaceholder)]}>
                  {t('session.branchSync.searchPlaceholder')}
                </Text>
              </TextField.Placeholder>
            </TextField>
            {query.length > 0 ? (
              <Button
                onPress={() => {
                  nativeQuery.set('');
                  setQuery('');
                }}
                modifiers={[
                  buttonStyle('borderless'),
                  accessibilityLabel(t('shared.clear')),
                  frame({ width: 44, height: 44 }),
                  contentShape(shapes.rectangle()),
                ]}
              >
                <Image
                  systemName="xmark.circle.fill"
                  size={iconSize.sm}
                  modifiers={[foregroundStyle(colors.textSecondary)]}
                />
              </Button>
            ) : null}
          </HStack>
        </VStack>
      ) : undefined}
    >
      <ComposerSectionSettingsHeader.Provider value={true}>
        {/* Selected branch sync status + one-tap pull */}
        {showSyncCard ? (
          <Section>
            <HStack
              spacing={spacing.md}
              testID="newSession.worktreeBranchSyncCard"
              modifiers={[
                frame({ maxWidth: Infinity, minHeight: 44 }),
                padding({ vertical: spacing.xs }),
              ]}
            >
              <Image
                systemName="arrow.triangle.branch"
                size={iconSize.action}
                modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 24 })]}
              />
              <VStack alignment="leading" spacing={3}>
                <Text
                  modifiers={[
                    font({ textStyle: 'body', weight: 'medium' }),
                    foregroundStyle(colors.textPrimary),
                    lineLimit(1),
                  ]}
                >
                  {displayBranchName(activeBranch, remoteDefaultBranch)}
                </Text>
                {syncSubtitle ? (
                  <Text
                    testID="newSession.worktreeBranchSyncStatus"
                    modifiers={[
                      font({ textStyle: 'footnote' }),
                      foregroundStyle(sync.error ? colors.errorText : colors.textSecondary),
                      fixedSize({ horizontal: false, vertical: true }),
                      lineLimit(2),
                    ]}
                  >
                    {syncSubtitle}
                  </Text>
                ) : null}
              </VStack>
              <Spacer />
              <Button
                onPress={() => void sync.sync()}
                testID="newSession.worktreeBranchSyncButton"
                modifiers={[
                  buttonStyle('bordered'),
                  buttonBorderShape('capsule'),
                  controlSize('small'),
                  fixedSize({ horizontal: true, vertical: false }),
                  frame({ minHeight: 44 }),
                  contentShape(shapes.rectangle()),
                  disableModifier(syncButtonDisabled),
                  accessibilityLabel(
                    sync.busy ? t('session.branchSync.syncingShort') : t('session.branchSync.syncButton'),
                  ),
                ]}
              >
                <HStack spacing={spacing.xs}>
                  {sync.busy ? (
                    <ProgressView modifiers={[controlSize('mini')]} />
                  ) : (
                    <Image systemName="arrow.clockwise" size={iconSize.xs} />
                  )}
                  <Text modifiers={[font({ textStyle: 'footnote', weight: 'medium' }), lineLimit(1)]}>
                    {sync.busy ? t('session.branchSync.syncingShort') : t('session.branchSync.syncButton')}
                  </Text>
                </HStack>
              </Button>
            </HStack>
          </Section>
        ) : null}

        {/* Checkout feedback notice (e.g. switched with undo button) */}
        {!worktreeEnabled && checkout.notice ? (
          <Section>
            <VStack
              alignment="leading"
              spacing={spacing.sm}
              modifiers={[
                frame({ maxWidth: Infinity, alignment: 'leading' }),
                padding({ vertical: spacing.xs }),
              ]}
            >
              <HStack alignment="top" spacing={spacing.sm}>
                <Image
                  systemName="info.circle"
                  size={iconSize.md}
                  modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 20 })]}
                />
                <Text
                  testID="newSession.checkoutNotice"
                  modifiers={[
                    font({ textStyle: 'footnote' }),
                    foregroundStyle(colors.textSecondary),
                    fixedSize({ horizontal: false, vertical: true }),
                    frame({ maxWidth: Infinity, alignment: 'leading' }),
                  ]}
                >
                  {checkout.notice.message}
                </Text>
              </HStack>
              {checkout.notice.undoReceiptId ? (
                <Button
                  onPress={() => void checkout.undo(checkout.notice!.undoReceiptId!)}
                  testID="newSession.checkoutUndoButton"
                  modifiers={[
                    buttonStyle('bordered'),
                    buttonBorderShape('capsule'),
                    controlSize('small'),
                    fixedSize({ horizontal: true, vertical: false }),
                    frame({ minHeight: 44 }),
                    contentShape(shapes.rectangle()),
                    disableModifier(checkout.busy),
                    accessibilityLabel(t('session.checkout.undo')),
                  ]}
                >
                  <HStack spacing={spacing.xs}>
                    <Image systemName="arrow.uturn.backward" size={iconSize.xs} />
                    <Text modifiers={[font({ textStyle: 'footnote', weight: 'medium' }), lineLimit(1)]}>
                      {t('session.checkout.undo')}
                    </Text>
                  </HStack>
                </Button>
              ) : null}
            </VStack>
          </Section>
        ) : null}

        {/* Checkout error / block banner */}
        {!worktreeEnabled && checkoutBannerError ? (
          <Section>
            <NativeErrorNotice
              message={checkoutBannerError}
              testID="newSession.checkoutErrorNotice"
            />
          </Section>
        ) : null}

        {/* Checkout saved stashes recovery */}
        {!worktreeEnabled && checkoutStatus?.stashes.length ? (
          <Section>
            {checkoutStatus.stashes.map((stash) => {
              const restoreDisabled = Boolean(
                checkout.busy || checkoutStatus.blocked || checkoutStatus.files.length > 0,
              );
              return (
                <HStack
                  key={stash.id}
                  spacing={spacing.md}
                  modifiers={[
                    frame({ maxWidth: Infinity, minHeight: 44 }),
                    padding({ vertical: spacing.xs }),
                  ]}
                >
                  <Image
                    systemName="archivebox"
                    size={iconSize.md}
                    modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 20 })]}
                  />
                  <Text
                    testID="newSession.checkoutStashRow"
                    modifiers={[
                      font({ textStyle: 'footnote' }),
                      foregroundStyle(colors.textSecondary),
                      fixedSize({ horizontal: false, vertical: true }),
                      frame({ maxWidth: Infinity, alignment: 'leading' }),
                      lineLimit(2),
                    ]}
                  >
                    {t('session.checkout.savedChanges', { branch: stash.branch })}
                  </Text>
                  <Button
                    onPress={() => void checkout.restoreStash(stash.id)}
                    testID="newSession.checkoutRestoreStashButton"
                    modifiers={[
                      buttonStyle('bordered'),
                      buttonBorderShape('capsule'),
                      controlSize('small'),
                      fixedSize({ horizontal: true, vertical: false }),
                      frame({ minHeight: 44 }),
                      contentShape(shapes.rectangle()),
                      disableModifier(restoreDisabled),
                      accessibilityLabel(t('session.checkout.restore')),
                    ]}
                  >
                    <Text modifiers={[font({ textStyle: 'footnote', weight: 'medium' }), lineLimit(1)]}>
                      {t('session.checkout.restore')}
                    </Text>
                  </Button>
                </HStack>
              );
            })}
          </Section>
        ) : null}

        {/* Running sessions checkout block with one-tap "Use worktree" escape hatch */}
        {!worktreeEnabled && checkoutRunningBlocked ? (
          <Section>
            <VStack
              alignment="leading"
              spacing={spacing.sm}
              testID="newSession.checkoutRunningNotice"
              modifiers={[
                frame({ maxWidth: Infinity, alignment: 'leading' }),
                padding({ vertical: spacing.xs }),
              ]}
            >
              <HStack alignment="top" spacing={spacing.sm}>
                <Image
                  systemName="exclamationmark.triangle"
                  size={iconSize.md}
                  modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 20 })]}
                />
                <VStack alignment="leading" spacing={3}>
                  <Text
                    modifiers={[
                      font({ textStyle: 'footnote', weight: 'medium' }),
                      foregroundStyle(colors.textPrimary),
                      fixedSize({ horizontal: false, vertical: true }),
                    ]}
                  >
                    {t(
                      runningSessions.length === 1
                        ? 'session.checkout.runningTitle_one'
                        : 'session.checkout.runningTitle',
                      { count: runningSessions.length, name: runningSessions[0]?.name },
                    )}
                  </Text>
                  <Text
                    modifiers={[
                      font({ textStyle: 'footnote' }),
                      foregroundStyle(colors.textSecondary),
                      fixedSize({ horizontal: false, vertical: true }),
                    ]}
                  >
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
                </VStack>
              </HStack>
              {canUseWorktree && onUseWorktree ? (
                <Button
                  onPress={() => {
                    onUseWorktree();
                    handleClose();
                  }}
                  testID="newSession.checkoutUseWorktreeButton"
                  modifiers={[
                    buttonStyle('bordered'),
                    buttonBorderShape('capsule'),
                    controlSize('small'),
                    fixedSize({ horizontal: true, vertical: false }),
                    frame({ minHeight: 44 }),
                    contentShape(shapes.rectangle()),
                    accessibilityLabel(t('session.checkout.startWorktree')),
                  ]}
                >
                  <Text modifiers={[font({ textStyle: 'footnote', weight: 'medium' }), lineLimit(1)]}>
                    {t('session.checkout.startWorktree')}
                  </Text>
                </Button>
              ) : null}
            </VStack>
          </Section>
        ) : idleFooterText ? (
          <Section>
            <HStack
              alignment="top"
              spacing={spacing.sm}
              modifiers={[
                ...MULTILINE_ROW_INSETS,
                frame({ maxWidth: Infinity, alignment: 'leading' }),
              ]}
            >
              <Image
                systemName="info.circle"
                size={iconSize.md}
                modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 20 })]}
              />
              <Text
                testID="newSession.checkoutIdleNotice"
                modifiers={[
                  font({ textStyle: 'footnote' }),
                  foregroundStyle(colors.textSecondary),
                  fixedSize({ horizontal: false, vertical: true }),
                  frame({ maxWidth: Infinity, alignment: 'leading' }),
                ]}
              >
                {idleFooterText}
              </Text>
            </HStack>
            {canUseWorktree && onUseWorktree ? (
              <ComposerNativeRow
                modifiers={ROW_INSETS}
                leading={
                  <Image
                    systemName="arrow.triangle.branch"
                    size={iconSize.action}
                    modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 24 })]}
                  />
                }
                title={t('session.checkout.useWorktree')}
                onPress={() => {
                  onUseWorktree();
                  handleClose();
                }}
                testID="newSession.checkoutUseWorktreeButton"
              />
            ) : null}
          </Section>
        ) : null}

        {/* Branch list states */}
        {loading ? (
          <Section>
            <HStack
              spacing={spacing.sm}
              modifiers={[frame({ maxWidth: Infinity, minHeight: 44, alignment: 'center' })]}
            >
              <ProgressView />
              <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
                {t('session.new.worktreeBranchesLoading')}
              </Text>
            </HStack>
          </Section>
        ) : failed || allBranches.length === 0 ? (
          <Section>
            <ComposerNativeRow
              modifiers={ROW_INSETS}
              title={t('session.new.worktreeBranchesRetry')}
              leading={
                <Image
                  systemName="arrow.clockwise"
                  size={iconSize.action}
                  modifiers={[foregroundStyle(colors.textSecondary), frame({ width: 24 })]}
                />
              }
              onPress={onRetryBranches}
              testID="newSession.worktreeBranchSheet.retry"
            />
          </Section>
        ) : visibleBranches.length === 0 ? (
          <Section>
            <Text
              modifiers={[
                font({ textStyle: 'footnote' }),
                foregroundStyle(colors.textSecondary),
                frame({ maxWidth: Infinity, minHeight: 44, alignment: 'center' }),
              ]}
            >
              {t('session.branchSync.noMatch')}
            </Text>
          </Section>
        ) : (
          <>
            {remoteBranches.length > 0 ? (
              <Section title={t('session.branchSync.remoteGroup')}>
                {remoteBranches.map((branch) => {
                  const label = displayBranchName(branch, remoteDefaultBranch);
                  const selected = branch === activeBranch;
                  const occupied = !worktreeEnabled && !selected && occupiedSet.has(localBranchForOccupiedCheck(branch));
                  const rowDisabled = Boolean(disabled || checkout.busy || (!selected && (optionBlocked || occupied)));
                  const subtitle = occupied
                    ? t('session.checkout.errors.occupied', { branch: label })
                    : undefined;
                  return (
                    <ComposerNativeRow
                      key={branch}
                      modifiers={subtitle ? MULTILINE_ROW_INSETS : ROW_INSETS}
                      title={label}
                      subtitle={subtitle}
                      selected={selected}
                      disabled={rowDisabled}
                      onPress={() => {
                        if (!rowDisabled) {
                          setQuery('');
                          nativeQuery.set('');
                          onSelectBranch(branch);
                        }
                      }}
                      testID="newSession.worktreeBranchSheet.option"
                    />
                  );
                })}
              </Section>
            ) : null}

            {localBranches.length > 0 ? (
              <Section title={remoteDefaultBranch ? t('session.branchSync.localGroup') : undefined}>
                {localBranches.map((branch) => {
                  const selected = branch === activeBranch;
                  const occupied = !worktreeEnabled && !selected && occupiedSet.has(localBranchForOccupiedCheck(branch));
                  const rowDisabled = Boolean(disabled || checkout.busy || (!selected && (optionBlocked || occupied)));
                  const subtitle = occupied
                    ? t('session.checkout.errors.occupied', { branch })
                    : undefined;
                  return (
                    <ComposerNativeRow
                      key={branch}
                      modifiers={subtitle ? MULTILINE_ROW_INSETS : ROW_INSETS}
                      title={branch}
                      subtitle={subtitle}
                      titleAccessory={selected && checkoutRunningBlocked ? (
                        <Text
                          modifiers={[
                            font({ textStyle: 'caption' }),
                            foregroundStyle(colors.textTertiary),
                          ]}
                        >
                          {t('session.checkout.running')}
                        </Text>
                      ) : undefined}
                      selected={selected}
                      disabled={rowDisabled}
                      onPress={() => {
                        if (!rowDisabled) {
                          setQuery('');
                          nativeQuery.set('');
                          onSelectBranch(branch);
                        }
                      }}
                      testID="newSession.worktreeBranchSheet.option"
                    />
                  );
                })}
              </Section>
            ) : null}
          </>
        )}
      </ComposerSectionSettingsHeader.Provider>
    </ComposerSheet>
  );
}
