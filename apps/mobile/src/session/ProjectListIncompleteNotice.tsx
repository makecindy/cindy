import { Pressable, View } from "react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { fontWeight, lineHeight, spacing, typeScale, useTheme } from "@/theme";

export function ProjectListIncompleteNotice({
  refreshing,
  onRetry,
}: {
  refreshing: boolean;
  onRetry(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <View
      testID="newSession.projectListIncomplete"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm,
      }}
    >
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          color: colors.textSecondary,
          fontSize: typeScale.footnote,
          lineHeight: lineHeight.caption,
        }}
      >
        {t("session.new.projectListIncomplete")}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("session.new.projectListRetryLabel")}
        accessibilityState={{ disabled: refreshing, busy: refreshing }}
        disabled={refreshing}
        hitSlop={spacing.sm}
        onPress={onRetry}
        testID="newSession.projectListRetry"
        style={({ pressed }) => ({
          paddingHorizontal: spacing.sm,
          paddingVertical: spacing.xs,
          opacity: refreshing ? 0.5 : pressed ? 0.6 : 1,
        })}
      >
        <Text
          style={{
            color: colors.textPrimary,
            fontSize: typeScale.footnote,
            lineHeight: lineHeight.caption,
            fontWeight: fontWeight.medium,
          }}
        >
          {t("session.new.projectListRetry")}
        </Text>
      </Pressable>
    </View>
  );
}
