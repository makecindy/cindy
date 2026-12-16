import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { AlertCircle, RotateCw, X } from 'lucide-react-native';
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
} from '@/theme';
import { useRemoteProjectAliases } from './remoteProjectAliases';
import {
  cancelMobileProjectImportJob,
  dismissMobileProjectImportJob,
  formatMobileProjectCloneProgress,
  formatMobileProjectImportFailure,
  retryMobileProjectImportJob,
  useMobileProjectImports,
  type ScopedMobileProjectImportJob,
} from './projectImportStore';

export function ProjectImportBanner({
  deviceId,
  deviceNames,
  style,
}: {
  deviceId?: string | null;
  deviceNames?: ReadonlyMap<string, string>;
  style?: StyleProp<ViewStyle>;
}) {
  const imports = useMobileProjectImports(deviceId);
  if (imports.length === 0) return null;
  return (
    <View style={[styles.container, style]} testID="projectImports.banner">
      {imports.map((entry) => (
        <ProjectImportBannerRow
          key={`${entry.deviceId}:${entry.job.id}`}
          entry={entry}
          deviceLabel={!deviceId ? deviceNames?.get(entry.deviceId) : undefined}
        />
      ))}
    </View>
  );
}

function ProjectImportBannerRow({
  entry,
  deviceLabel,
}: {
  entry: ScopedMobileProjectImportJob;
  deviceLabel?: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { invoke } = useDeviceLinkActions();
  const snapshots = useRemoteProjectAliases();
  const [busy, setBusy] = useState(false);

  const { deviceId, job } = entry;
  const isCloning = job.status === 'cloning';
  const isCancelling = job.status === 'cancelling';
  const isFailed = job.status === 'failed';
  const ownerStamp = snapshots.get(deviceId)?.ownerStamp;

  const statusText = isFailed
    ? formatMobileProjectImportFailure(job.errorCode, t)
    : isCancelling
      ? t('settings.projectInfo.importProgress.cancelling')
      : formatMobileProjectCloneProgress(job.progress, t);

  const percent =
    typeof job.progress?.percent === 'number' && Number.isFinite(job.progress.percent)
      ? Math.max(4, Math.min(100, job.progress.percent))
      : null;

  const handleCancel = async () => {
    if (busy || !isCloning || !ownerStamp) return;
    setBusy(true);
    try {
      const cancelled = await cancelMobileProjectImportJob(deviceId, job.id, invoke, ownerStamp);
      if (!cancelled) {
        Alert.alert(t('settings.projectInfo.importActions.cancelFailed'));
      }
    } catch {
      Alert.alert(t('settings.projectInfo.importActions.cancelFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (busy || !isFailed || !ownerStamp) return;
    setBusy(true);
    try {
      const dismissed = await dismissMobileProjectImportJob(deviceId, job.id, invoke, ownerStamp);
      if (!dismissed) {
        Alert.alert(t('settings.projectInfo.failed'));
      }
    } catch {
      Alert.alert(t('settings.projectInfo.failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (busy || !isFailed || !ownerStamp) return;
    setBusy(true);
    try {
      const retried = await retryMobileProjectImportJob(deviceId, job, invoke, ownerStamp);
      if (!retried) {
        Alert.alert(t('settings.projectInfo.createFailed'));
      }
    } catch {
      Alert.alert(t('settings.projectInfo.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceListRow,
          borderColor: isFailed ? colors.errorBorder : colors.border,
        },
      ]}
      testID={`projectImport.row.${job.id}`}
    >
      <View style={styles.topRow}>
        <View style={styles.leadingIcon}>
          {isFailed ? (
            <AlertCircle
              color={colors.errorText}
              size={iconSize.md}
              strokeWidth={iconStroke.regular}
            />
          ) : (
            <ActivityIndicator color={colors.textSecondary} size="small" />
          )}
        </View>
        <View style={styles.body}>
          <View style={styles.titleRow}>
            <Text style={[styles.title, { color: colors.textPrimary }]} numberOfLines={1}>
              {job.name}
            </Text>
            {deviceLabel ? (
              <Text style={[styles.deviceLabel, { color: colors.textTertiary }]} numberOfLines={1}>
                · {deviceLabel}
              </Text>
            ) : null}
          </View>
          <Text
            style={[
              styles.subtitle,
              { color: isFailed ? colors.errorText : colors.textSecondary },
            ]}
            numberOfLines={job.errorCode === 'git_missing' ? undefined : 1}
          >
            {statusText}
          </Text>
        </View>
        <View style={styles.actions}>
          {isCloning ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('settings.projectInfo.importActions.cancel')}
              disabled={busy || !ownerStamp}
              hitSlop={8}
              onPress={() => void handleCancel()}
              style={({ pressed }) => [
                styles.iconButton,
                { backgroundColor: colors.surfaceChip },
                pressed && styles.pressed,
              ]}
              testID={`projectImport.cancel.${job.id}`}
            >
              <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.medium} />
            </Pressable>
          ) : null}
          {isFailed ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('settings.projectInfo.importActions.retry')}
                disabled={busy || !ownerStamp}
                hitSlop={8}
                onPress={() => void handleRetry()}
                style={({ pressed }) => [
                  styles.iconButton,
                  { backgroundColor: colors.surfaceChip },
                  pressed && styles.pressed,
                ]}
                testID={`projectImport.retry.${job.id}`}
              >
                <RotateCw
                  color={colors.textSecondary}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.medium}
                />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('settings.projectInfo.importActions.dismiss')}
                disabled={busy || !ownerStamp}
                hitSlop={8}
                onPress={() => void handleDismiss()}
                style={({ pressed }) => [
                  styles.iconButton,
                  { backgroundColor: colors.surfaceChip },
                  pressed && styles.pressed,
                ]}
                testID={`projectImport.dismiss.${job.id}`}
              >
                <X
                  color={colors.textSecondary}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.medium}
                />
              </Pressable>
            </>
          ) : null}
        </View>
      </View>
      {isCloning || isCancelling ? (
        <View style={[styles.progressTrack, { backgroundColor: colors.border }]}>
          <View
            style={[
              styles.progressFill,
              {
                backgroundColor: colors.statusAccent,
                width: `${percent ?? 35}%`,
              },
            ]}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.xs,
  },
  card: {
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  leadingIcon: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minWidth: 0,
  },
  title: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.medium,
    flexShrink: 1,
  },
  deviceLabel: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    flexShrink: 1,
  },
  subtitle: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums'],
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  iconButton: {
    width: 28,
    height: 28,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.72,
  },
  progressTrack: {
    height: 2,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radius.pill,
  },
});
