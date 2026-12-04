import { Image, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, typeScale } from '@/theme/tokens';

/**
 * 账号头像(设置页头部、左侧抽屉、账号切换列表共用)。
 * - 有图:圆形裁切;
 * - 无图:取名称首字母(大写),同一套字重 600 + textPrimary,只随尺寸换字号档;
 * - 设置页头部 56、抽屉 / 列表行 44、首页顶栏 32。
 * 浮起面按规范带 1px 描边,不靠 surfaceElevated 的色差分层。
 */
export type MobileUserAvatarSize = 'large' | 'regular' | 'compact';

export const AVATAR_DIMENSION: Record<MobileUserAvatarSize, number> = {
  large: 56,
  regular: iconSize.hero,
  compact: iconSize.display,
};

function mobileUserAvatarInitial(name: string | null | undefined): string {
  // Whole code point, so a name starting with an emoji or astral character stays intact.
  return (Array.from(name?.trim() ?? '')[0] ?? '?').toUpperCase();
}

export function MobileUserAvatar({
  imageUrl,
  name,
  size = 'regular',
  inset = 0,
  bordered = true,
  transparentSurface = false,
  dimImage = false,
  testID,
}: {
  imageUrl?: string | null;
  name: string | null | undefined;
  size?: MobileUserAvatarSize;
  inset?: number;
  bordered?: boolean;
  transparentSurface?: boolean;
  dimImage?: boolean;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const dimension = AVATAR_DIMENSION[size] - 2 * inset;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.avatar,
        bordered && styles.avatarBorder,
        transparentSurface && !imageUrl && styles.transparentSurface,
        { height: dimension, width: dimension },
      ]}
      testID={testID}
    >
      {imageUrl ? (
        <Image source={{ uri: imageUrl }} style={[{ height: dimension, width: dimension }, dimImage && styles.dimImage]} />
      ) : (
        <Text style={{ large: styles.initialLarge, regular: styles.initialRegular, compact: styles.initialCompact }[size]}>
          {mobileUserAvatarInitial(name)}
        </Text>
      )}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    avatar: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.pill,
      flexShrink: 0,
      justifyContent: 'center',
      overflow: 'hidden',
    },
    avatarBorder: {
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    transparentSurface: {
      backgroundColor: 'transparent',
    },
    dimImage: {
      opacity: 0.72,
    },
    initialLarge: {
      color: colors.textPrimary,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.title,
    },
    initialRegular: {
      color: colors.textPrimary,
      fontSize: typeScale.subtitle,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.subtitle,
    },
    initialCompact: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.bodySmall,
    },
  });
