import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { ConnectionNoticeOverlay, useDelayedConnectionNotice } from '@/components/ConnectionNoticeOverlay';
import { MainWindowActionButton, StatusDot } from '@/components/MobilePrimitives';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import {
  isMobileAgentNetReenrollmentApprovalReason,
  useMobileAgentNetVisibleRefusalReason,
} from './agentNetRefusal';

export function AgentNetRefusalBanner({
  density = 'default',
  variant = 'bar',
  suppressed = false,
}: {
  density?: 'default' | 'compact';
  variant?: 'bar' | 'inline';
  suppressed?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const push = useGuardedPush();
  const network = useLocalNetworkStatus();
  const reason = useMobileAgentNetVisibleRefusalReason();
  const active = !suppressed && network !== 'unavailable' && reason !== null;
  const visible = useDelayedConnectionNotice(active);
  if (!visible || reason === null) return null;
  const compact = density === 'compact';
  const title = t('relay.agentNet.bannerTitle');
  const copy = t(
    isMobileAgentNetReenrollmentApprovalReason(reason)
      ? 'relay.agentNet.bannerNeedsApprovalHint'
      : 'relay.agentNet.bannerHint',
  );
  const actionLabel = t('relay.agentNet.openSettings');
  return (
    <ConnectionNoticeOverlay>
      <View
        style={[
          styles.root,
          compact && styles.rootCompact,
          variant === 'inline' && styles.rootInline,
        ]}
        testID="agentNetRefusal.banner"
      >
        <StatusDot tone="off" />
        <View style={[styles.textBlock, compact && styles.textBlockCompact]}>
          <Text ellipsizeMode="tail" numberOfLines={1} style={styles.title} testID="agentNetRefusal.title">
            {compact ? `${title} · ${copy}` : title}
          </Text>
          {!compact ? (
            <Text ellipsizeMode="tail" numberOfLines={2} style={styles.copy} testID="agentNetRefusal.copy">
              {copy}
            </Text>
          ) : null}
        </View>
        <MainWindowActionButton
          action={{
            accessibilityLabel: actionLabel,
            label: actionLabel,
            onPress: () => push('/settings/connection'),
            testID: 'agentNetRefusal.openSettings',
          }}
          density="compact"
          style={styles.button}
        />
      </View>
    </ConnectionNoticeOverlay>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.container,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  rootCompact: {
    minHeight: 36,
    paddingVertical: 2,
  },
  rootInline: {
    minHeight: 42,
    paddingHorizontal: spacing.md,
  },
  textBlock: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  textBlockCompact: {
    gap: 0,
  },
  title: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  copy: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  button: {
    minHeight: 30,
    minWidth: 0,
    paddingHorizontal: spacing.sm,
  },
});
