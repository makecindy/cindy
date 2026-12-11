import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { fontWeight, lineHeight, radius, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';

export function BotGroupExternalBadge({ testID = 'botGroup.externalBadge' }: { testID?: string }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.pill} testID={testID}>
      <Text numberOfLines={1} style={styles.label}>
        {t('groupChat.externalBadge')}
      </Text>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  pill: {
    flexShrink: 0,
    borderRadius: radius.micro,
    paddingHorizontal: spacing.xs + 2,
    backgroundColor: `${colors.groupMentionText}24`,
    alignSelf: 'center',
  },
  label: {
    color: colors.groupMentionText,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    fontWeight: fontWeight.medium,
  },
});
