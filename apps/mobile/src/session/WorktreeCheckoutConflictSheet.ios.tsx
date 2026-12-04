import { useEffect, useRef, useState } from 'react';
import {
  DisclosureGroup,
  HStack,
  Image,
  Spacer,
  Text,
  VStack,
} from '@expo/ui/swift-ui';
import {
  fixedSize,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  padding,
  truncationMode,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { iconSize, spacing, typeScale, useTheme } from '@/theme';
import { ComposerSheet } from './ComposerSheet';
import { ComposerNativeRow } from './ComposerNativeRow';
import { ComposerNativeSection as Section } from './ComposerNativeSection';
import { ContextSheetFooterButton } from './ContextSheet';
import { ComposerSectionSettingsHeader } from './composerSectionHeader';
import type { WorktreeCheckoutConflictSheetProps } from './WorktreeCheckoutConflictSheet';

type CheckoutStrategyChoice = 'carry' | 'stash' | 'worktree';

const LEADING_ICON_WIDTH = 24;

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
 * Native iOS SwiftUI sheet for resolving uncommitted changes when switching
 * the main repository branch via `worktree:checkout`.
 */
export function WorktreeCheckoutConflictSheet({
  checkout,
  onUseWorktree,
}: WorktreeCheckoutConflictSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { dialog, busy } = checkout;

  // Retain the latest dialog snapshot while the native BottomSheet plays its dismiss animation.
  const lastDialogRef = useRef(dialog);
  if (dialog) lastDialogRef.current = dialog;
  const activeDialog = dialog ?? lastDialogRef.current;

  const [strategy, setStrategy] = useState<CheckoutStrategyChoice>('carry');
  const [filesOpen, setFilesOpen] = useState(false);

  useEffect(() => {
    if (!dialog) return;
    setStrategy(dialog.status.carryAllowed ? 'carry' : 'stash');
    setFilesOpen(false);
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
    if (busy || !dialog) return;
    if (strategy === 'worktree') {
      if (!onUseWorktree) return;
      onUseWorktree(dialog.branch);
      checkout.usedWorktree();
      return;
    }
    void checkout.confirmSwitch(strategy === 'carry' ? 'carry' : 'stash');
  };

  const idleFooterText = idleSessions.length > 0
    ? t(
        idleSessions.length === 1
          ? 'session.checkout.dialogSessions_one'
          : 'session.checkout.dialogSessions',
        {
          name: idleSessions[0]?.name,
          count: idleSessions.length,
          branch: targetBranch,
        },
      )
    : undefined;

  return (
    <ComposerSheet
      visible={Boolean(dialog)}
      initialSnap="full"
      onClose={() => {
        if (!busy) checkout.closeDialog();
      }}
      onClosed={() => {
        if (!dialog) lastDialogRef.current = undefined;
      }}
      preventDismiss={busy}
      title={targetBranch ? t('session.checkout.title', { branch: targetBranch }) : ''}
      testID="newSession.checkoutConflictSheet"
      nativeContent
      footer={activeDialog ? (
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
      ) : undefined}
    >
      {activeDialog ? (
        <ComposerSectionSettingsHeader.Provider value={true}>
          {checkout.errorMessage ? (
            <Section>
              <NativeErrorNotice
                message={checkout.errorMessage}
                testID="newSession.checkoutConflictError"
              />
            </Section>
          ) : null}

          {/* Uncommitted files summary + native collapsible list */}
          <Section>
            <DisclosureGroup
              isExpanded={filesOpen}
              onIsExpandedChange={setFilesOpen}
              testID="newSession.checkoutToggleFiles"
            >
              <DisclosureGroup.Label>
                <Text
                  modifiers={[
                    font({ textStyle: 'footnote' }),
                    foregroundStyle(colors.textSecondary),
                    fixedSize({ horizontal: false, vertical: true }),
                  ]}
                >
                  {t('session.checkout.dirtyDescription', {
                    branch: currentBranch,
                    count: files.length,
                  })}
                </Text>
              </DisclosureGroup.Label>
              <VStack
                alignment="leading"
                spacing={spacing.sm}
                testID="newSession.checkoutFilesList"
                modifiers={[padding({ top: spacing.xs, bottom: spacing.xs })]}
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
                    <HStack
                      key={file}
                      spacing={spacing.sm}
                      modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' })]}
                    >
                      <VStack alignment="leading" spacing={2}>
                        <Text
                          modifiers={[
                            font({ size: typeScale.footnote, weight: 'medium', design: 'monospaced' }),
                            foregroundStyle(colors.textPrimary),
                            lineLimit(1),
                          ]}
                        >
                          {fileName}
                        </Text>
                        {dirPath ? (
                          <Text
                            modifiers={[
                              font({ textStyle: 'caption' }),
                              foregroundStyle(colors.textTertiary),
                              lineLimit(1),
                              truncationMode('head'),
                            ]}
                          >
                            {dirPath}
                          </Text>
                        ) : null}
                      </VStack>
                      <Spacer />
                      {metaLabel ? (
                        <Text
                          modifiers={[
                            font({ size: typeScale.caption, design: 'monospaced' }),
                            foregroundStyle(colors.textSecondary),
                            fixedSize({ horizontal: true, vertical: false }),
                          ]}
                        >
                          {metaLabel}
                        </Text>
                      ) : null}
                    </HStack>
                  );
                })}
                {extraFileCount > 0 ? (
                  <Text
                    modifiers={[
                      font({ textStyle: 'caption' }),
                      foregroundStyle(colors.textTertiary),
                    ]}
                  >
                    {t('session.checkout.moreFiles', { count: extraFileCount })}
                  </Text>
                ) : null}
              </VStack>
            </DisclosureGroup>
          </Section>

          {/* Strategy selection group */}
          <Section
            title={t('session.checkout.question')}
            footer={idleFooterText ? (
              <Text
                modifiers={[
                  font({ textStyle: 'footnote' }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {idleFooterText}
              </Text>
            ) : undefined}
          >
            <ComposerNativeRow
              leading={
                <Image
                  systemName="arrow.right.circle"
                  size={iconSize.action}
                  modifiers={[foregroundStyle(colors.textSecondary), frame({ width: LEADING_ICON_WIDTH })]}
                />
              }
              title={t('session.checkout.carry', { branch: targetBranch })}
              subtitle={
                activeDialog.status.carryAllowed
                  ? t('session.checkout.carryDescription', { branch: targetBranch })
                  : t('session.checkout.carryConflict', { branch: targetBranch })
              }
              selected={strategy === 'carry'}
              disabled={!activeDialog.status.carryAllowed || busy}
              onPress={() => setStrategy('carry')}
              testID="newSession.checkoutStrategy.carry"
            />
            <ComposerNativeRow
              leading={
                <Image
                  systemName="archivebox"
                  size={iconSize.action}
                  modifiers={[foregroundStyle(colors.textSecondary), frame({ width: LEADING_ICON_WIDTH })]}
                />
              }
              title={t('session.checkout.stash')}
              subtitle={t('session.checkout.stashDescription', {
                branch: targetBranch,
                current: currentBranch,
              })}
              selected={strategy === 'stash'}
              disabled={busy}
              onPress={() => setStrategy('stash')}
              testID="newSession.checkoutStrategy.stash"
            />
            {onUseWorktree ? (
              <ComposerNativeRow
                leading={
                  <Image
                    systemName="arrow.triangle.branch"
                    size={iconSize.action}
                    modifiers={[foregroundStyle(colors.textSecondary), frame({ width: LEADING_ICON_WIDTH })]}
                  />
                }
                title={t('session.checkout.useWorktree')}
                subtitle={t('session.checkout.useWorktreeDescription', { branch: targetBranch })}
                selected={strategy === 'worktree'}
                disabled={busy}
                onPress={() => setStrategy('worktree')}
                testID="newSession.checkoutStrategy.worktree"
              />
            ) : null}
          </Section>
        </ComposerSectionSettingsHeader.Provider>
      ) : null}
    </ComposerSheet>
  );
}
