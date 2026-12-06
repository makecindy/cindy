import { memo } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { quotaLevelFromRemaining } from "@cindy/maker-shared/quota-level";
import { useTheme } from "@/theme";
import { radius } from "@/theme/tokens";
import { QUOTA_PIE_SIZE, QuotaLeftPie } from "./QuotaLeftPie";

/**
 * Both pickers draw the real remainder, without a native minimum fill width.
 * `style` only resizes the track (the picker's 24pt default, or a row-wide bar without the expiring pie); the fill colors are fixed.
 */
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
  /** Optional cycle (e.g. weekly) remaining % rendered as a subtle background layer when 5h throttles below it. */
  cycleRemaining?: number | null;
  label: string;
  /**
   * 混合余额里有额度可以尽情用(快重置、还用不完)：这几份平均还剩多少(%)。给了就在条的右边画一个小饼图，条让出位置，
   * 整体仍是原来的宽度(来源页里各行的图标与标题才对得齐)。
   */
  expiringLeft?: number;
  /** 反色底(如来源栏选中格 `colors.cta`)：正常余量与底槽改用 `colors.ctaText`。 */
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
  // Shared with every quota surface: 30% or less left is yellow, 10% or less is red.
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
