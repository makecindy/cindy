import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Pause,
  Play,
  Share2,
  Trash2,
  Upload,
  X,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import type { MobileFileTransferRecord } from '@/device-link/resumableFileTransfer';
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

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return kb >= 10 ? `${Math.round(kb)} KB` : `${Math.max(kb, 0.1).toFixed(1)} KB`;
}

export interface RemoteDesktopFileTransferSheetProps {
  visible: boolean;
  records: readonly MobileFileTransferRecord[];
  onClose(): void;
  onSendFile(): void;
  onPause(id: string): void;
  onResume(id: string): void;
  onCancel(id: string): void;
  onShare(uri: string): void;
  onClearFinished(): void;
}

/**
 * Light/Dark tokenized Mobile file transfer sheet (zero hardcoded colors, zero native changes).
 */
export function RemoteDesktopFileTransferSheet({
  visible,
  records,
  onClose,
  onSendFile,
  onPause,
  onResume,
  onCancel,
  onShare,
  onClearFinished,
}: RemoteDesktopFileTransferSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const hasFinished = records.some(
    (item) =>
      item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled',
  );

  return (
    <Modal
      transparent
      animationType="fade"
      visible={visible}
      onRequestClose={onClose}
      supportedOrientations={['portrait', 'landscape']}
      statusBarTranslucent
    >
      <View style={[styles.backdrop, { backgroundColor: colors.overlay }]}>
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: colors.surfaceElevated,
              borderColor: colors.border,
            },
          ]}
        >
          <View style={styles.header}>
            <Text style={[styles.title, { color: colors.textPrimary }]}>
              {t('remoteDesktop.fileTransferTitle')}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('remoteDesktop.close')}
              onPress={onClose}
              style={({ pressed }) => [
                styles.iconBtn,
                pressed && mobileInteractionStyles.pressed,
              ]}
            >
              <X
                size={iconSize.action}
                strokeWidth={iconStroke.regular}
                color={colors.textSecondary}
              />
            </Pressable>
          </View>

          <View style={styles.toolbar}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('remoteDesktop.fileTransferSend')}
              onPress={onSendFile}
              style={({ pressed }) => [
                styles.sendButton,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                },
                pressed && mobileInteractionStyles.pressed,
              ]}
            >
              <Upload
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
                color={colors.textPrimary}
              />
              <Text style={[styles.sendButtonText, { color: colors.textPrimary }]}>
                {t('remoteDesktop.fileTransferSend')}
              </Text>
            </Pressable>
            {hasFinished ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('remoteDesktop.fileTransferClear')}
                onPress={onClearFinished}
                style={({ pressed }) => [
                  styles.iconBtn,
                  pressed && mobileInteractionStyles.pressed,
                ]}
              >
                <Trash2
                  size={iconSize.md}
                  strokeWidth={iconStroke.regular}
                  color={colors.textSecondary}
                />
              </Pressable>
            ) : null}
          </View>

          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            {records.length === 0 ? (
              <Text style={[styles.empty, { color: colors.textSecondary }]}>
                {t('remoteDesktop.fileTransferEmpty')}
              </Text>
            ) : (
              records.map((item) => {
                const percent =
                  item.size > 0
                    ? Math.min(100, Math.round((item.transferredBytes / item.size) * 100))
                    : item.state === 'completed'
                      ? 100
                      : 0;
                const isActive = item.state === 'active' || item.state === 'pending';
                const isResumable = item.state === 'paused' || item.state === 'failed';
                const isCancellable = isActive || item.state === 'paused';
                const statusColor =
                  item.state === 'failed' ? colors.errorText : colors.textSecondary;

                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      {
                        backgroundColor: colors.surface,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <View style={styles.cardRow}>
                      <View style={styles.cardMeta}>
                        {item.direction === 'upload' ? (
                          <ArrowUpFromLine
                            size={iconSize.sm}
                            strokeWidth={iconStroke.regular}
                            color={colors.textSecondary}
                          />
                        ) : (
                          <ArrowDownToLine
                            size={iconSize.sm}
                            strokeWidth={iconStroke.regular}
                            color={colors.textSecondary}
                          />
                        )}
                        <Text
                          numberOfLines={1}
                          style={[styles.fileName, { color: colors.textPrimary }]}
                        >
                          {item.fileName || t('remoteDesktop.fileTransferUnnamed')}
                        </Text>
                      </View>
                      <View style={styles.actions}>
                        {isActive ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('remoteDesktop.fileTransferPause')}
                            onPress={() => onPause(item.id)}
                            style={styles.smallBtn}
                          >
                            <Pause size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
                          </Pressable>
                        ) : null}
                        {isResumable ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('remoteDesktop.fileTransferResume')}
                            onPress={() => onResume(item.id)}
                            style={styles.smallBtn}
                          >
                            <Play size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
                          </Pressable>
                        ) : null}
                        {isCancellable ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('remoteDesktop.fileTransferCancel')}
                            onPress={() => onCancel(item.id)}
                            style={styles.smallBtn}
                          >
                            <X size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} />
                          </Pressable>
                        ) : null}
                        {item.state === 'completed' && item.savedUri ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('remoteDesktop.fileTransferShare')}
                            onPress={() => onShare(item.savedUri!)}
                            style={styles.smallBtn}
                          >
                            <Share2 size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
                          </Pressable>
                        ) : null}
                      </View>
                    </View>

                    <View
                      style={[styles.progressTrack, { backgroundColor: colors.border }]}
                      accessibilityRole="progressbar"
                      accessibilityValue={{ min: 0, max: 100, now: percent }}
                    >
                      <View
                        style={[
                          styles.progressFill,
                          {
                            width: `${percent}%`,
                            backgroundColor:
                              item.state === 'failed' ? colors.statusError : colors.textPrimary,
                          },
                        ]}
                      />
                    </View>

                    <View style={styles.cardFooter}>
                      <Text style={[styles.metaText, { color: statusColor }]}>
                        {item.state === 'active'
                          ? `${formatBytes(item.transferredBytes)} / ${formatBytes(item.size)}`
                          : t(`remoteDesktop.fileTransferState.${item.state}`)}
                      </Text>
                      <Text style={[styles.metaText, { color: colors.textSecondary }]}>
                        {item.state === 'active' && item.speedBps > 0
                          ? `${percent}% · ${formatBytes(item.speedBps)}/s`
                          : `${percent}%`}
                      </Text>
                    </View>
                  </View>
                );
              })
            )}
          </ScrollView>

          <MainWindowActionButton
            action={{ label: t('remoteDesktop.close'), onPress: onClose }}
            style={styles.closeBtn}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.lg,
  },
  sheet: {
    width: 340,
    maxWidth: '100%',
    maxHeight: '80%',
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.lg,
    gap: spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: typeScale.title,
    lineHeight: lineHeight.title,
    fontWeight: fontWeight.semibold,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sendButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    minHeight: 40,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sendButtonText: {
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    justifyContent: 'center',
    alignItems: 'center',
  },
  list: {
    maxHeight: 280,
  },
  listContent: {
    gap: spacing.sm,
  },
  empty: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    textAlign: 'center',
    paddingVertical: spacing.md,
  },
  card: {
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.sm,
    gap: spacing.xs,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  cardMeta: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  fileName: {
    flex: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  smallBtn: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    justifyContent: 'center',
    alignItems: 'center',
  },
  progressTrack: {
    height: 4,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radius.pill,
  },
  cardFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  metaText: {
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
  },
  closeBtn: {
    alignSelf: 'stretch',
  },
});
