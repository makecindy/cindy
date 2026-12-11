import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Cloud, Lock } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, StatusDot } from '@/components/MobilePrimitives';
import type { MobileHomeNoDeviceContext } from '@/session/mobileHome';
import {
  fontWeight,
  iconSize,
  iconStroke,
  radius,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

export function RemoteAccessGuide({
  context,
  copy,
  onRecheck,
  onRetryAccess,
  rechecking = false,
  retrying = false,
  style,
  testID,
  title,
}: {
  context: MobileHomeNoDeviceContext;
  copy: string;
  onRecheck?(): void;
  onRetryAccess?(): void;
  rechecking?: boolean;
  retrying?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  title: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { reason } = context;
  const connectSteps = [
    t('deviceLink.connectStep1'),
    t('deviceLink.connectStep2'),
    t('deviceLink.connectStep3'),
  ];
  const sectionLabels: Record<MobileHomeNoDeviceContext['reason'], string | null> = {
    firstRun: t('deviceLink.sectionFirstRun'),
    offline: t('deviceLink.sectionOffline'),
    remoteDisabled: t('deviceLink.sectionRemoteDisabled'),
    accessRevoked: t('deviceLink.sectionAccessRevoked'),
  };
  const sectionLabel = sectionLabels[reason];
  return (
    <View style={[styles.root, style]} testID={testID}>
      <View style={styles.heroBlock}>
        <Text style={styles.eyebrow}>{t('deviceLink.brandEyebrow')}</Text>
        <Text style={styles.heroTitle}>{title}</Text>
        <Text style={styles.lede}>{copy}</Text>
      </View>

      <View style={styles.section}>
        {sectionLabel ? <Text style={styles.sectionLabel}>{sectionLabel}</Text> : null}

        {reason === 'firstRun' ? (
          <View style={styles.card}>
            {connectSteps.map((step, index) => (
              <View key={step} style={styles.stepRow}>
                <View style={styles.stepBadge}>
                  <Text style={styles.stepBadgeText}>{index + 1}</Text>
                </View>
                <Text style={styles.stepText}>{step}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {reason === 'offline' || reason === 'accessRevoked' ? (
          <View style={styles.card}>
            {context.devices.map((device) => (
              <View key={device.deviceId} style={styles.deviceRow} testID={`home.remoteGuide.device.${device.deviceId}`}>
                {reason === 'accessRevoked' ? (
                  <Lock color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                ) : (
                  <StatusDot tone="off" />
                )}
                <Text numberOfLines={1} style={styles.deviceName}>{device.name}</Text>
                {device.statusDetail ? (
                  <Text numberOfLines={1} style={styles.deviceStatus}>{device.statusDetail}</Text>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}

        {reason === 'remoteDisabled' ? (
          <View style={styles.card}>
            <Text style={styles.instructionText}>{connectSteps[2]}</Text>
          </View>
        ) : null}

        {reason === 'accessRevoked' && onRetryAccess ? (
          <MainWindowActionButton
            action={{
              busy: retrying,
              label: t('deviceLink.retryAccess'),
              onPress: onRetryAccess,
              testID: 'home.remoteGuide.retryAccess',
              tone: 'primary',
            }}
            style={styles.ctaButton}
          />
        ) : null}

        {(reason === 'offline' || reason === 'remoteDisabled') && onRecheck ? (
          <MainWindowActionButton
            action={{
              busy: rechecking,
              label: t('deviceLink.recheck'),
              onPress: onRecheck,
              testID: 'home.remoteGuide.recheck',
            }}
            style={styles.ctaButton}
          />
        ) : null}
      </View>

      <View style={styles.teaserCard}>
        <Cloud color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
        <View style={styles.teaserBody}>
          <Text style={styles.teaserTitle}>{t('deviceLink.cloudTeaserTitle')}</Text>
          <Text style={styles.teaserCopy}>{t('deviceLink.cloudTeaserCopy')}</Text>
        </View>
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: {
    gap: spacing.xl,
  },
  heroBlock: {
    gap: spacing.md,
  },
  eyebrow: {
    ...textStyles.footnote,
    color: colors.textTertiary,
    fontWeight: fontWeight.semibold,
    textTransform: 'uppercase',
  },
  heroTitle: {
    ...textStyles.largeTitle,
    color: colors.textPrimary,
    fontWeight: fontWeight.semibold,
  },
  lede: {
    ...textStyles.bodyRelaxed,
    color: colors.textSecondary,
  },
  section: {
    gap: spacing.sm,
  },
  sectionLabel: {
    ...textStyles.footnote,
    color: colors.textTertiary,
    fontWeight: fontWeight.semibold,
    textTransform: 'uppercase',
  },
  card: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.lg,
    padding: spacing.lg,
  },
  stepRow: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.md,
  },
  stepBadge: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    height: 22,
    justifyContent: 'center',
    width: 22,
  },
  stepBadgeText: {
    ...textStyles.caption,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  stepText: {
    ...textStyles.body,
    color: colors.textPrimary,
    flex: 1,
  },
  instructionText: {
    ...textStyles.body,
    color: colors.textPrimary,
  },
  deviceRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
  },
  deviceName: {
    ...textStyles.body,
    color: colors.textPrimary,
    flexShrink: 1,
    fontWeight: fontWeight.medium,
  },
  deviceStatus: {
    ...textStyles.footnote,
    color: colors.textTertiary,
    flex: 1,
    textAlign: 'right',
  },
  ctaButton: {
    marginTop: spacing.xs,
    minHeight: 44,
  },
  teaserCard: {
    alignItems: 'flex-start',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.container,
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.lg,
  },
  teaserBody: {
    flex: 1,
    gap: spacing.xs,
  },
  teaserTitle: {
    ...textStyles.footnote,
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  teaserCopy: {
    ...textStyles.footnote,
    color: colors.textSecondary,
  },
});
