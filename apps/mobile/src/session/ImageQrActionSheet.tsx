import { useCallback, useEffect, useRef } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Copy, ExternalLink, type LucideIcon } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ImageQrResolution } from '@cindy/maker-shared/image-qr-code';
import { Text } from '@/components/AppText';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { SheetModal } from '@/session/SheetModal';
import {
  formatMobileImageQrCopyLabel,
  formatMobileImageQrOpenLabel,
  performMobileImageQrCopy,
  performMobileImageQrOpen,
} from '@/session/imageQrScanner';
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

type QrSheetActionKind = 'open' | 'copy';

interface QrSheetRow {
  kind: QrSheetActionKind;
  label: string;
  icon?: LucideIcon;
}

export function ImageQrActionSheet({
  qr,
  visible,
  nativePresentation = false,
  onClose,
}: {
  qr: ImageQrResolution | null;
  visible: boolean;
  nativePresentation?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const owner = getMobileAuthOwner();
  const pendingRef = useRef<{ owner: MobileAuthOwnerGeneration; kind: QrSheetActionKind; qr: ImageQrResolution } | null>(null);
  const lastQrRef = useRef<ImageQrResolution | null>(qr);
  if (qr) lastQrRef.current = qr;
  const displayQr = qr ?? lastQrRef.current;

  useEffect(() => {
    if (visible) pendingRef.current = null;
  }, [visible]);

  const handleClosed = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending || !isMobileAuthOwnerCurrent(pending.owner)) return;
    if (pending.kind === 'open') performMobileImageQrOpen(pending.qr, t);
    else performMobileImageQrCopy(pending.qr, t);
  }, [t]);

  const closeWithoutAction = useCallback(() => {
    pendingRef.current = null;
    onClose();
  }, [onClose]);

  if (!displayQr) return null;

  const rows: QrSheetRow[] = [];
  const openLabel = formatMobileImageQrOpenLabel(displayQr, t);
  if (openLabel) {
    rows.push({ kind: 'open', label: openLabel, icon: ExternalLink });
  }
  rows.push({
    kind: 'copy',
    label: formatMobileImageQrCopyLabel(displayQr, t),
    icon: Copy,
  });

  const select = (kind: QrSheetActionKind) => {
    if (!visible || owner.switching || !isMobileAuthOwnerCurrent(owner)) return;
    pendingRef.current = { owner, kind, qr: displayQr };
    onClose();
  };

  return (
    <SheetModal
      nativePresentation={nativePresentation}
      backdropTestID="imageQr.actions.backdrop"
      onBackdropPress={closeWithoutAction}
      onClosed={handleClosed}
      onRequestClose={closeWithoutAction}
      visible={visible}
    >
      <View style={[styles.cardArea, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <View style={styles.actionCard} testID="imageQr.actions.sheet">
          {rows.map((row, index) => {
            const Icon = row.icon;
            return (
              <View key={row.kind}>
                {index > 0 ? <View style={styles.separator} /> : null}
                <Pressable
                  accessibilityLabel={row.label}
                  accessibilityRole="button"
                  onPress={() => select(row.kind)}
                  style={({ pressed }) => [styles.actionRow, pressed && styles.pressed]}
                  testID={`imageQr.actions.${row.kind}`}
                >
                  {Icon ? (
                    <Icon color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
                  ) : null}
                  <Text numberOfLines={1} style={styles.actionLabel}>
                    {row.label}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </View>
        <Pressable
          accessibilityLabel={t('session.common.cancel')}
          accessibilityRole="button"
          onPress={closeWithoutAction}
          style={({ pressed }) => [styles.cancelCard, pressed && styles.pressed]}
          testID="imageQr.actions.cancel"
        >
          <Text style={styles.cancelText}>{t('session.common.cancel')}</Text>
        </Pressable>
      </View>
    </SheetModal>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    cardArea: { gap: spacing.sm, paddingHorizontal: spacing.md },
    actionCard: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    actionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 54,
      paddingHorizontal: spacing.lg,
    },
    separator: { backgroundColor: colors.sheetActionBorder, height: StyleSheet.hairlineWidth },
    actionLabel: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    cancelCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center',
      minHeight: 54,
      overflow: 'hidden',
    },
    cancelText: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    pressed: { opacity: 0.72 },
  });
