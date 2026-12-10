import { memo } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { quotaLevelFromRemaining } from "@cindy/maker-shared/quota-level";
import { useTheme } from "@/theme";
import { radius } from "@/theme/tokens";
import { QUOTA_PIE_SIZE, QuotaLeftPie } from "./QuotaLeftPie";

export const ModelQuotaBar = memo(function ModelQuotaBar({
  remaining,
  cycleRemaining,
  label,
  expiringLeft,
  inverted = false,
  style,
  testID,
}: {
  remaining: number;
  cycleRemaining?: number | null;
  label: string;
  expiringLeft?: number;
  inverted?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const { colors } = useTheme();
  const now = Math.max(0, Math.min(100, remaining));
  const cycle =
    typeof cycleRemaining === "number" && Number.isFinite(cycleRemaining)
      ? Math.max(0, Math.min(100, cycleRemaining))
      : null;
  const showCycleLayer = cycle !== null && cycle > now + 1;
  const level = quotaLevelFromRemaining(now);
  const fillColor =
    level === "crit"
      ? colors.quotaBarCrit
      : level === "warn"
        ? colors.quotaBarWarn
        : inverted
          ? colors.ctaText
          : colors.textSecondary;

  const bar = (
    <View
      accessibilityLabel={label}
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now }}
      style={[
        styles.track,
        expiringLeft !== undefined && styles.trackBesidePie,
        !inverted && { backgroundColor: colors.surfaceChip },
        style,
      ]}
      testID={testID}
    >
      {inverted ? (
        <View style={[styles.invertedTrack, { backgroundColor: colors.ctaText }]} />
      ) : null}
      {showCycleLayer ? (
        <View
          style={[
            styles.cycleFill,
            { width: `${cycle}%`, backgroundColor: inverted ? colors.ctaText : colors.textSecondary },
            cycle < 98.5 && { borderRightWidth: 1, borderRightColor: inverted ? colors.ctaText : colors.textPrimary },
          ]}
        />
      ) : null}
      <View
        style={[styles.fill, { width: `${now}%`, backgroundColor: fillColor }]}
      />
    </View>
  );
  if (expiringLeft === undefined) return bar;
  return (
    <View style={styles.withPie}>
      {bar}
      <QuotaLeftPie percent={expiringLeft} testID={testID ? `${testID}.expiring` : undefined} />
    </View>
  );
});

const styles = StyleSheet.create({
  track: {
    borderRadius: radius.pill,
    height: 3,
    overflow: "hidden",
    width: 24,
  },
  trackBesidePie: {
    width: 24 - QUOTA_PIE_SIZE - 2,
  },
  withPie: {
    alignItems: "center",
    flexDirection: "row",
    gap: 2,
    width: 24,
  },
  cycleFill: {
    bottom: 0,
    left: 0,
    opacity: 0.38,
    position: "absolute",
    top: 0,
  },
  invertedTrack: {
    bottom: 0,
    left: 0,
    opacity: 0.28,
    position: "absolute",
    right: 0,
    top: 0,
  },
  fill: {
    height: "100%",
  },
});
