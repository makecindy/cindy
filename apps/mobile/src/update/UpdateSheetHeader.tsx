import { Image, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

const APP_ICON = require('../../assets/update/app-icon.jpg');
const APP_ICON_SIZE = 48;

export interface UpdateSheetHeaderProps {
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTestID?: string;
}

/**
 * 方案 A 统一底部更新 / 公告卡头部：48pt Cindy 图标 + 标题 + 可选渠道角标（如 TestFlight）+ 版本/日期副标题。
 * 与 AndroidUpdateSheet 及 MobileUpdateNoticeSheet 共享，保证 6 态视觉完全一致。
 */
export function UpdateSheetHeader({
  title,
  subtitle,
  badge,
  badgeTestID,
}: UpdateSheetHeaderProps) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.header}>
      <Image accessibilityIgnoresInvertColors source={APP_ICON} style={styles.appIcon} />
      <View style={styles.headerText}>
        <View style={styles.titleRow}>
          <Text accessibilityRole="header" numberOfLines={2} style={styles.title}>
            {title}
          </Text>
          {badge ? (
            <View style={styles.badge} testID={badgeTestID}>
              <Text numberOfLines={1} style={styles.badgeText}>
                {badge}
              </Text>
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <Text numberOfLines={1} style={styles.subtitle}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
  },
  appIcon: {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    height: APP_ICON_SIZE,
    width: APP_ICON_SIZE,
  },
  headerText: {
    flex: 1,
    gap: spacing.xs / 2,
  },
  titleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  title: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
  },
  badge: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs / 2,
  },
  badgeText: {
    color: colors.textSecondary,
    fontSize: typeScale.micro,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.micro,
  },
  subtitle: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    lineHeight: lineHeight.caption,
  },
});
