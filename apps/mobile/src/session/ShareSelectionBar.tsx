import { HomeHeaderGlassButton } from "./HomeHeaderGlassButton";
import { useState } from "react";
import { FileText, Share as ShareIcon, X } from "lucide-react-native";
import { Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { ShareImageNativeButton } from "@/session/ShareImageNativeButton";
import { useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from "@/theme/tokens";

export function ShareSelectionBar({
  busy,
  busyTarget,
  count,
  onCancel,
  onShare,
  onShareMarkdown,
}: {
  busy?: boolean;
  busyTarget?: "image" | "markdown";
  count: number;
  onCancel(): void;
  onShare(): void;
  onShareMarkdown?: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { width, fontScale } = useWindowDimensions();
  const [barWidth, setBarWidth] = useState<number | null>(null);
  const stacked = (barWidth ?? width) / fontScale < (onShareMarkdown ? 520 : 360);
  const actionDisabled = busy === true || count === 0;
  const imageBusy = busy === true && busyTarget !== "markdown";
  const markdownBusy = busy === true && busyTarget === "markdown";

  const cancelIcon = (
    <X
      color={colors.textPrimary}
      size={iconSize.action}
      strokeWidth={iconStroke.regular}
    />
  );
  const cancelButton = (
    <HomeHeaderGlassButton
      accessibilityLabel={t("session.shareImage.cancel")}
      onPress={onCancel}
      testID="session.shareImage.cancel"
    >
      {cancelIcon}
    </HomeHeaderGlassButton>
  );
  const countLabel = (
    <View style={styles.count}>
      <Text ellipsizeMode="tail" numberOfLines={1} style={styles.titleText}>
        {t("session.shareImage.title")}
      </Text>
      <Text ellipsizeMode="tail" numberOfLines={1} style={styles.countText}>
        {t("session.shareImage.subtitle", { count })}
      </Text>
    </View>
  );
  const shareButton = (
    <Pressable
      accessibilityLabel={t("session.shareImage.share")}
      accessibilityRole="button"
      accessibilityState={{ disabled: actionDisabled }}
      disabled={actionDisabled}
      onPress={onShare}
      style={({ pressed }) => [
        styles.shareButton,
        actionDisabled && styles.disabled,
        pressed && styles.pressed,
      ]}
      testID="session.shareImage.share"
    >
      <ShareIcon
        color={colors.ctaText}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
      <Text ellipsizeMode="tail" numberOfLines={1} style={styles.shareLabel}>
        {imageBusy
          ? t("session.shareImage.generating")
          : t("session.shareImage.share")}
      </Text>
    </Pressable>
  );
  const shareMarkdownButton = onShareMarkdown ? (
    <Pressable
      accessibilityLabel={t("session.shareImage.shareMarkdown")}
      accessibilityRole="button"
      accessibilityState={{ disabled: actionDisabled }}
      disabled={actionDisabled}
      onPress={onShareMarkdown}
      style={({ pressed }) => [
        styles.shareMarkdownButton,
        actionDisabled && styles.disabled,
        pressed && styles.pressed,
      ]}
      testID="session.shareImage.shareMarkdown"
    >
      <FileText
        color={colors.textPrimary}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
      <Text ellipsizeMode="tail" numberOfLines={1} style={styles.shareMarkdownLabel}>
        {markdownBusy
          ? t("session.shareImage.generating")
          : t("session.shareImage.shareMarkdown")}
      </Text>
    </Pressable>
  ) : null;

  return (
    <View
      onLayout={({ nativeEvent }) => setBarWidth(nativeEvent.layout.width)}
      style={[styles.container, stacked && styles.stacked]}
      testID="session.shareImage.bar"
    >
      <View style={[styles.summary, stacked && styles.fullWidth]}>
        {cancelButton}
        {countLabel}
      </View>
      <View style={[styles.action, stacked && styles.stackedAction]}>
        {onShareMarkdown ? (
          <ShareImageNativeButton
            label={
              markdownBusy
                ? t("session.shareImage.generating")
                : t("session.shareImage.shareMarkdown")
            }
            disabled={actionDisabled}
            onPress={onShareMarkdown}
            testID="session.shareImage.shareMarkdown"
            variant="secondary"
          >
            {shareMarkdownButton}
          </ShareImageNativeButton>
        ) : null}
        <ShareImageNativeButton
          label={
            imageBusy
              ? t("session.shareImage.generating")
              : t("session.shareImage.share")
          }
          disabled={actionDisabled}
          onPress={onShare}
        >
          {shareButton}
        </ShareImageNativeButton>
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      alignItems: "center",
      backgroundColor: colors.surfaceTranslucent,
      borderTopColor: colors.borderTranslucent,
      borderTopWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      gap: spacing.sm,
      minHeight: 64,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    count: { flex: 1, minWidth: 0 },
    summary: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
    },
    stacked: { flexDirection: "column", alignItems: "stretch" },
    fullWidth: { flex: 0 },
    action: {
      alignItems: "center",
      flexDirection: "row",
      flexShrink: 0,
      flexWrap: "wrap",
      gap: spacing.sm,
      justifyContent: "flex-end",
    },
    stackedAction: { alignSelf: "stretch" },
    titleText: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    countText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      marginTop: spacing.xs,
    },
    shareButton: {
      alignItems: "center",
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      flexDirection: "row",
      justifyContent: "center",
      gap: spacing.sm,
      maxWidth: "100%",
      minHeight: 44,
      minWidth: 112,
      paddingHorizontal: spacing.lg,
    },
    shareLabel: {
      color: colors.ctaText,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    shareMarkdownButton: {
      alignItems: "center",
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      justifyContent: "center",
      gap: spacing.sm,
      maxWidth: "100%",
      minHeight: 44,
      minWidth: 112,
      paddingHorizontal: spacing.lg,
    },
    shareMarkdownLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    disabled: { opacity: 0.46 },
    pressed: { opacity: 0.72 },
  });
