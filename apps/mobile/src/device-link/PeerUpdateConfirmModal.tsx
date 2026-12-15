import { Modal, StyleSheet, View } from 'react-native';
import { AlertTriangle, ArrowUpCircle } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { MainWindowActionGroup } from '@/components/MobilePrimitives';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from '@/theme/tokens';
import type { PeerUpdateConfirmTarget } from './peerAppUpdateStore';

export function PeerUpdateConfirmModal({
  target,
  submitting,
  error,
  onCancel,
  onConfirm,
}: {
  target: PeerUpdateConfirmTarget | null;
  submitting: boolean;
  error: string | null;
  onCancel(): void;
  onConfirm(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();

  const platformHint =
    target?.platform === 'linux'
      ? t('devices.management.peerUpdate.confirm.linuxPermissionHint')
      : target?.platform === 'win32'
        ? t('devices.management.peerUpdate.confirm.windowsPermissionHint')
        : null;

  return (
    <Modal
      supportedOrientations={['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right']}
      animationType="fade"
      transparent
      visible={target !== null}
      onRequestClose={() => {
        if (!submitting) onCancel();
      }}
    >
      <View style={styles.backdrop} testID="peerUpdate.confirm.backdrop">
        <ModalContentArea>
          {target ? (
            <View style={styles.card} testID="peerUpdate.confirm.modal">
              <Text style={styles.title}>
                {t('devices.management.peerUpdate.confirm.title', { name: target.deviceName })}
              </Text>
              <View style={styles.versionBadge} testID="peerUpdate.confirm.version">
                <ArrowUpCircle
                  color={colors.statusReady}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.regular}
                />
                <Text numberOfLines={1} style={styles.versionText}>
                  {`${target.currentVersion} → ${target.targetVersion}`}
                </Text>
              </View>
              <Text style={styles.description}>
                {t('devices.management.peerUpdate.confirm.description', {
                  from: target.currentVersion,
                  to: target.targetVersion,
                })}
              </Text>
              {target.busy ? (
                <View style={styles.warningBox} testID="peerUpdate.confirm.busyWarning">
                  <AlertTriangle
                    color={colors.statusAccent}
                    size={iconSize.md}
                    strokeWidth={iconStroke.regular}
                    style={styles.warningIcon}
                  />
                  <Text style={styles.warningText}>
                    {t('devices.management.peerUpdate.confirm.busyWarning')}
                  </Text>
                </View>
              ) : null}
              {platformHint ? (
                <Text style={styles.hint} testID="peerUpdate.confirm.platformHint">
                  {platformHint}
                </Text>
              ) : null}
              {error ? (
                <Text accessibilityRole="alert" style={styles.error} testID="peerUpdate.confirm.error">
                  {error}
                </Text>
              ) : null}
              <MainWindowActionGroup
                primaryActions={[
                  {
                    accessibilityLabel: t('devices.management.peerUpdate.confirm.action'),
                    busy: submitting,
                    disabled: submitting,
                    label: t('devices.management.peerUpdate.confirm.action'),
                    onPress: onConfirm,
                    testID: 'peerUpdate.confirm.action',
                    tone: 'primary',
                  },
                ]}
                cancelAction={{
                  accessibilityLabel: t('devices.common.cancel'),
                  disabled: submitting,
                  label: t('devices.common.cancel'),
                  onPress: onCancel,
                  testID: 'peerUpdate.confirm.cancel',
                }}
                testID="peerUpdate.confirm.actions"
              />
            </View>
          ) : null}
        </ModalContentArea>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    backdrop: {
      alignItems: 'center',
      backgroundColor: colors.overlay,
      flex: 1,
      justifyContent: 'center',
      paddingHorizontal: spacing.xl,
    },
    card: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.md,
      maxWidth: 360,
      padding: spacing.lg,
      width: '100%',
    },
    title: {
      color: colors.textPrimary,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.title,
    },
    versionBadge: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    versionText: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    description: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.bodySmall,
    },
    warningBox: {
      alignItems: 'flex-start',
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    warningIcon: {
      marginTop: spacing.xs,
    },
    warningText: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    hint: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    error: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
  });
