import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { FolderX, RefreshCw, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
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
import { isWorktreeChannelNotAllowedError } from './newSessionWorktree';
import {
  clearWorktreeRestoreBannerDismissal,
  dismissWorktreeRestoreBanner,
  isWorktreeRestoreBannerDismissed,
  resolveWorktreeRestoreBannerVariant,
  worktreeNameFromPath,
  worktreeRestoreBannerSignature,
  worktreeRestoreErrorReason,
  worktreeRestoreFailureI18nKey,
  type MobileWorktreeRestoreResult,
  type MobileWorktreeRestoreStatus,
  type WorktreeAutoRestoreFailureReason,
  type WorktreeRestoreBannerVariant,
} from './worktreeRestoreBannerModel';

type BannerPhase = 'hidden' | 'restorable' | 'restoring' | 'unavailable';

export interface WorktreeRestoreBannerProps {
  deviceId: string;
  sessionId: string;
  online: boolean;
  hasWorktree: boolean;
  onRestored?: () => void;
  recheckKey?: string | null;
}

export function WorktreeRestoreBanner({
  deviceId,
  sessionId,
  online,
  hasWorktree,
  onRestored,
  recheckKey,
}: WorktreeRestoreBannerProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke } = useDeviceLinkActions();

  const [phase, setPhase] = useState<BannerPhase>('hidden');
  const [variant, setVariant] = useState<WorktreeRestoreBannerVariant>('missing');
  const [worktreePath, setWorktreePath] = useState('');
  const [autoRestoreFailure, setAutoRestoreFailure] = useState<WorktreeAutoRestoreFailureReason | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackIsError, setFeedbackIsError] = useState(false);
  const scopeGenerationRef = useRef(0);
  const restoreVersionRef = useRef(0);
  const restoringRef = useRef(false);

  useLayoutEffect(() => {
    scopeGenerationRef.current += 1;
    restoringRef.current = false;
    setPhase('hidden');
    setFeedback(null);
    setFeedbackIsError(false);
    return () => {
      scopeGenerationRef.current += 1;
      restoringRef.current = false;
    };
  }, [deviceId, hasWorktree, online, sessionId]);

  useEffect(() => {
    if (!online || !hasWorktree || !deviceId || !sessionId) return;
    const generation = scopeGenerationRef.current;
    const restoreVersion = restoreVersionRef.current;
    const duringRestore = restoringRef.current;
    let cancelled = false;
    const isCurrentStatus = () => !cancelled && generation === scopeGenerationRef.current
      && !duringRestore && !restoringRef.current && restoreVersion === restoreVersionRef.current;
    void (async () => {
      try {
        const status = await invoke<MobileWorktreeRestoreStatus>(
          deviceId,
          'worktree:restore-status',
          [sessionId],
        );
        if (!isCurrentStatus()) return;
        const resolved = resolveWorktreeRestoreBannerVariant(status);
        if (!resolved) {
          if (status?.state === 'present' && !status.hasSnapshot) {
            setPhase('hidden');
            await clearWorktreeRestoreBannerDismissal(deviceId, sessionId);
          } else if (status?.state) {
            setPhase(current => current === 'unavailable' && status.state === 'gone' ? current : 'hidden');
          }
          return;
        }
        const signature = worktreeRestoreBannerSignature(resolved.variant, resolved.worktreePath);
        const dismissed = !resolved.autoRestoreFailed
          && await isWorktreeRestoreBannerDismissed(deviceId, sessionId, signature);
        if (!isCurrentStatus()) return;
        if (dismissed) {
          setPhase('hidden');
          return;
        }
        setFeedback(null);
        setFeedbackIsError(false);
        setWorktreePath(resolved.worktreePath);
        setVariant(resolved.variant);
        setAutoRestoreFailure(resolved.autoRestoreFailed && status.state === 'restorable'
          ? status.autoRestoreFailureReason ?? 'git-error' : null);
        setPhase('restorable');
      } catch (error) {
        if (isWorktreeChannelNotAllowedError(error)) return;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [deviceId, hasWorktree, invoke, online, recheckKey, sessionId]);

  const handleRestore = useCallback(async () => {
    if (phase !== 'restorable' || restoringRef.current) return;
    restoringRef.current = true;
    restoreVersionRef.current += 1;
    const generation = scopeGenerationRef.current;
    setPhase('restoring');
    setFeedback(null);
    setFeedbackIsError(false);
    try {
      const result = await invoke<MobileWorktreeRestoreResult>(
        deviceId,
        'worktree:restore-for-session',
        [sessionId],
      );
      if (generation !== scopeGenerationRef.current) return;
      if (result?.ok) {
        if (result.snapshotApplied === false) {
          setVariant('pending');
          setAutoRestoreFailure(null);
          setPhase('restorable');
          setFeedback(t('session.worktreeRestore.restoredNoSnapshot'));
          setFeedbackIsError(false);
        } else {
          setPhase('hidden');
          await clearWorktreeRestoreBannerDismissal(deviceId, sessionId);
          if (generation === scopeGenerationRef.current) {
            onRestored?.();
          }
        }
      } else {
        const message = t('session.worktreeRestore.failed', {
          message: t(worktreeRestoreFailureI18nKey(result?.reason)),
        });
        setPhase(result?.reason === 'gone' ? 'unavailable' : 'restorable');
        setFeedback(message);
        setFeedbackIsError(true);
      }
    } catch (error) {
      if (generation !== scopeGenerationRef.current) return;
      const message = t('session.worktreeRestore.failed', {
        message: t(worktreeRestoreFailureI18nKey(worktreeRestoreErrorReason(error))),
      });
      setPhase('restorable');
      setFeedback(message);
      setFeedbackIsError(true);
    } finally {
      if (generation === scopeGenerationRef.current) {
        restoreVersionRef.current += 1;
        restoringRef.current = false;
      }
    }
  }, [deviceId, invoke, onRestored, phase, sessionId, t]);

  const handleDismiss = useCallback(() => {
    setPhase('hidden');
    if (deviceId && sessionId && worktreePath && !autoRestoreFailure) {
      void dismissWorktreeRestoreBanner(
        deviceId,
        sessionId,
        worktreeRestoreBannerSignature(variant, worktreePath),
      );
    }
  }, [autoRestoreFailure, deviceId, sessionId, variant, worktreePath]);

  if (!online || phase === 'hidden') return null;

  const restoring = phase === 'restoring';
  const pending = variant === 'pending';
  const name = worktreeNameFromPath(worktreePath);
  const hasError = Boolean(feedback) && feedbackIsError;

  return (
    <View style={styles.box} testID="session.worktreeRestoreBanner">
      <View style={styles.header}>
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.iconWrap}
        >
          <FolderX
            color={hasError ? colors.statusError : colors.textSecondary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        </View>
        <View style={styles.body}>
          <Text style={styles.message} testID="session.worktreeRestoreBanner.text">
            {pending
              ? t('session.worktreeRestore.textPendingSnapshot', { name })
              : autoRestoreFailure
                ? t('session.worktreeRestore.textAutoRestoreFailed', {
                    name,
                    message: t(worktreeRestoreFailureI18nKey(autoRestoreFailure)),
                  })
                : t('session.worktreeRestore.text', { name })}
          </Text>
          {feedback ? (
            <Text
              accessibilityLiveRegion="polite"
              style={hasError ? styles.feedback : styles.feedbackNotice}
            >
              {feedback}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('session.worktreeRestore.dismissTitle')}
          accessibilityState={{ disabled: restoring }}
          disabled={restoring}
          onPress={handleDismiss}
          hitSlop={8}
          style={({ pressed }) => [
            styles.dismissButton,
            restoring && styles.disabled,
            pressed && !restoring && styles.pressed,
          ]}
          testID="session.worktreeRestoreBanner.dismiss"
        >
          <X
            color={colors.textTertiary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        </Pressable>
      </View>
      {phase !== 'unavailable' ? <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            restoring
              ? t('session.worktreeRestore.restoring')
              : pending
                ? t('session.worktreeRestore.applySnapshotAction')
                : t('session.worktreeRestore.restoreAction')
          }
          accessibilityState={{ disabled: restoring, busy: restoring }}
          disabled={restoring}
          onPress={() => void handleRestore()}
          hitSlop={6}
          style={({ pressed }) => [
            styles.restoreButton,
            restoring && styles.disabled,
            pressed && !restoring && styles.pressed,
          ]}
          testID="session.worktreeRestoreBanner.restore"
        >
          {restoring ? (
            <ActivityIndicator color={colors.textPrimary} size="small" />
          ) : (
            <RefreshCw
              color={colors.textPrimary}
              size={iconSize.xs}
              strokeWidth={iconStroke.regular}
            />
          )}
          <Text style={styles.restoreLabel} numberOfLines={1}>
            {restoring
              ? t('session.worktreeRestore.restoring')
              : pending
                ? t('session.worktreeRestore.applySnapshotAction')
                : t('session.worktreeRestore.restoreAction')}
          </Text>
        </Pressable>
      </View> : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    box: {
      marginTop: spacing.sm,
      width: '100%',
      paddingVertical: spacing.sm + 2,
      paddingHorizontal: spacing.md,
      gap: spacing.sm,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceElevated,
      overflow: 'hidden',
    },
    header: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
    },
    iconWrap: {
      paddingTop: (lineHeight.caption - iconSize.sm) / 2,
      flexShrink: 0,
    },
    body: {
      flex: 1,
      flexShrink: 1,
      minWidth: 0,
      gap: spacing.xs / 2,
    },
    message: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    feedback: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    feedbackNotice: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    actions: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: iconSize.sm + spacing.sm,
    },
    restoreButton: {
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
    restoreLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    dismissButton: {
      width: 28,
      height: 28,
      marginTop: -spacing.xs,
      marginRight: -spacing.xs,
      alignItems: 'center',
      justifyContent: 'center',
    },
    disabled: {
      opacity: 0.5,
    },
    pressed: {
      opacity: 0.7,
    },
  });
