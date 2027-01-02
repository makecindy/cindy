import type { ViewInstance, TextInstance } from 'react-native';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, BackHandler, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { Text } from "@/components/AppText";
import Svg, { Path } from "react-native-svg";
import { useTranslation } from "react-i18next";
import {
  emptyRateHistory,
  formatThinkingShare,
  loadCachedRateHistory,
  recordRunningTokenRate,
  saveCachedRateHistory,
  type RateHistory,
} from "@cindy/maker-shared/usage-format";
import { useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  fontWeight,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from "@/theme/tokens";
import { usePaneViewport } from "@/platform/AdaptiveWindowContext";
import { RootOverlay, useOutsideTap } from "@/platform/OutsideTap";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { LayoutRect } from "@/platform/windowGeometry";

export function formatTokenRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate) || rate < 0) return "—";
  if (rate === 0) return "0";
  return rate < 0.1
    ? "<0.1"
    : rate >= 100
      ? rate.toFixed(0)
      : rate.toFixed(1).replace(/\.0$/, "");
}

export function RunningTokenRatePopover({
  sessionKey,
  startedAt,
  outputTokens,
  totalOutputTokens = outputTokens,
  measuredAverage,
  generationDurationMs,
  generationReliable,
  children,
  label,
  availableRegion,
  enabled = true,
  inline = false,
  history: managedHistory,
  tokenCountHint,
  tokenCountText,
}: {
  sessionKey: string;
  startedAt: number | null;
  outputTokens: number;
  totalOutputTokens?: number;
  measuredAverage?: number | null;
  generationDurationMs: number;
  generationReliable: boolean;
  children: ReactNode;
  label: string;
  availableRegion?: LayoutRect;
  enabled?: boolean;
  inline?: boolean;
  history?: RateHistory;
  tokenCountHint?: string;
  tokenCountText?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const viewport = usePaneViewport();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const anchorRef = useRef<ViewInstance>(null);
  const triggerRef = useRef<ViewInstance>(null);
  const cardFocusTarget = useRef<TextInstance>(null);
  const [anchor, setAnchor] = useState({ x: 0, y: 0, width: 0, height: 0 });
  const [cardHeight, setCardHeight] = useState(0);
  const measureAnchor = () =>
    anchorRef.current?.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height });
    });
  const region = availableRegion ?? {
    x: insets.left,
    y: insets.top,
    width: window.width - insets.left - insets.right,
    height: window.height - insets.top - insets.bottom,
  };
  const cardWidth = Math.max(
    1,
    Math.min(
      304,
      viewport.width - spacing.xl * 2,
      region.width - spacing.lg * 2,
    ),
  );
  const maxCardHeight = Math.max(1, region.height - spacing.lg * 2);
  const cardLeft = Math.max(
    region.x + spacing.lg,
    Math.min(
      anchor.x + anchor.width - cardWidth,
      region.x + region.width - spacing.lg - cardWidth,
    ),
  );
  const cardTop = Math.max(
    region.y + spacing.lg,
    Math.min(
      anchor.y - cardHeight,
      region.y + region.height - spacing.lg - cardHeight,
    ),
  );
  const [mode, setMode] = useState<"closed" | "pinned" | "held">("closed");
  const previousEnabled = useRef(enabled);
  useEffect(() => {
    if (previousEnabled.current !== enabled) setMode("closed");
    previousEnabled.current = enabled;
  }, [enabled]);
  useEffect(() => {
    if (!enabled && !tokenCountHint) setMode("closed");
  }, [enabled, tokenCountHint]);
  useEffect(
    () => setMode("closed"),
    [
      window.width,
      window.height,
      viewport.x,
      viewport.y,
      viewport.width,
      viewport.height,
      region.x,
      region.y,
      region.width,
      region.height,
    ],
  );
  const within = (
    x: number,
    y: number,
    rect: { x: number; y: number; width: number; height: number },
  ) =>
    x >= rect.x &&
    x <= rect.x + rect.width &&
    y >= rect.y &&
    y <= rect.y + rect.height;
  useOutsideTap(
    mode === "pinned",
    (x, y) =>
      within(x, y, anchor) ||
      within(x, y, {
        x: cardLeft,
        y: cardTop,
        width: cardWidth,
        height: cardHeight,
      }),
    () => {
      closedByOutsideTap.current = true;
      setMode("closed");
    },
  );
  const cardFocused = useRef(false);
  const closedByOutsideTap = useRef(false);
  useEffect(() => {
    if (mode === "pinned") return;
    if (
      cardFocused.current &&
      !closedByOutsideTap.current &&
      triggerRef.current
    )
      AccessibilityInfo.sendAccessibilityEvent(triggerRef.current, "focus");
    cardFocused.current = false;
    closedByOutsideTap.current = false;
  }, [mode]);
  useEffect(() => {
    if (mode !== "pinned") return;
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        setMode("closed");
        return true;
      },
    );
    return () => subscription.remove();
  }, [mode]);
  const longPressed = useRef(false);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    touchStart.current = null;
    longPressed.current = false;
  }, [viewport.x, viewport.y, viewport.width, viewport.height]);
  const [internalHistory, setInternalHistory] = useState(() => {
    const cached = loadCachedRateHistory(sessionKey);
    return cached
      ? { ...cached, baseline: null, lastReport: null, latestRate: null }
      : emptyRateHistory(null);
  });
  useEffect(() => {
    if (managedHistory) return;
    setInternalHistory((previous) =>
      recordRunningTokenRate(previous, {
        startedAt,
        outputTokens,
        generationDurationMs,
        generationReliable,
      }),
    );
  }, [
    managedHistory,
    startedAt,
    outputTokens,
    generationDurationMs,
    generationReliable,
  ]);
  const history = managedHistory ?? internalHistory;
  useEffect(() => {
    if (managedHistory) return;
    saveCachedRateHistory(sessionKey, internalHistory);
  }, [managedHistory, sessionKey, internalHistory]);
  if (!enabled && !tokenCountHint) return <View pointerEvents="none">{children}</View>;
  const recent =
    startedAt === null || startedAt === history.startedAt
      ? history.latestRate
      : null;
  const average = measuredAverage !== undefined ? measuredAverage :
    generationReliable && generationDurationMs > 0 && outputTokens > 0
      ? (outputTokens * 1000) / generationDurationMs
      : null;
  const samples = history.samples;
  const firstTime = samples[0]?.durationMs ?? 0;
  const span = (samples.at(-1)?.durationMs ?? 0) - firstTime;
  const ceiling = Math.max(1, ...samples.map((sample) => sample.rate));
  const points = samples.map((sample) => ({
    x: span > 0 ? 4 + ((sample.durationMs - firstTime) / span) * 108 : 112,
    y: 44 - (sample.rate / ceiling) * 36,
  }));
  const line = points
    .map((point, index) => `${index ? "L" : "M"}${point.x},${point.y}`)
    .join(" ");
  const thinkingShare =
    (startedAt === null || startedAt === history.startedAt) &&
    history.markStartedAt === history.startedAt
      ? formatThinkingShare(
          history.turnThinkingTokens ?? -1,
          history.turnThinkingOutputTokens ?? 0,
        )
      : null;
  const rateText = (rate: number | null) =>
    rate === null
      ? "—"
      : t("session.screen.tokenRate", { rate: formatTokenRate(rate) });
  const hintText = tokenCountHint
    ? `${tokenCountText ? `${tokenCountText} ` : ""}${tokenCountHint}`
    : undefined;
  const card = (
    <View
      pointerEvents={mode === "held" ? "none" : "auto"}
      onStartShouldSetResponder={() => true}
      onAccessibilityEscape={() => setMode("closed")}
      testID="session.tokenRate.card"
      onLayout={(event) => {
        setCardHeight(event.nativeEvent.layout.height);
        if (
          mode === "pinned" &&
          !cardFocused.current &&
          cardFocusTarget.current
        ) {
          cardFocused.current = true;
          AccessibilityInfo.sendAccessibilityEvent(
            cardFocusTarget.current,
            "focus",
          );
        }
      }}
      style={[
        styles.card,
        {
          width: cardWidth,
          maxHeight: maxCardHeight,
          left: cardLeft,
          top: cardTop,
          opacity: cardHeight > 0 ? 1 : 0,
        },
      ]}
      accessibilityLabel={
        enabled ? t("session.screen.tokenRateDescription") : hintText
      }
    >
      <ScrollView
        style={{ maxHeight: maxCardHeight - 2 }}
        contentContainerStyle={styles.cardContent}
      >
        {enabled ? (
          <>
            <View style={styles.top}>
              <View style={styles.metric}>
                <Text ref={cardFocusTarget} style={styles.label}>
                  {t(history.latestKind === "request" && recent !== null ? "session.screen.lastRequestRate" : "session.screen.currentRate")}
                </Text>
                <Text style={styles.value}>
                  {formatTokenRate(recent)}{" "}
                  <Text style={styles.label}>
                    {t("session.screen.tokenRateUnit")}
                  </Text>
                </Text>
              </View>
              <Svg
                width={120}
                height={48}
                viewBox="0 0 120 48"
                accessibilityLabel={t("session.screen.rateHistory")}
              >
                <Path d="M4 44H112" stroke={colors.textPrimary} opacity={0.12} />
                {points.length > 1 && (
                  <>
                    <Path
                      d={`${line} L112,44 L${points[0].x},44 Z`}
                      fill={colors.textPrimary}
                      opacity={0.08}
                    />
                    <Path
                      d={line}
                      fill="none"
                      stroke={colors.textPrimary}
                      strokeWidth={iconStroke.thin}
                      strokeLinejoin="round"
                    />
                  </>
                )}
              </Svg>
            </View>
            <View style={thinkingShare !== null ? styles.metricsSpread : styles.top}>
              {[
                ["averageRate", rateText(average)],
                [
                  "outputTotal",
                  t("session.screen.tokenCount", {
                    tokens:
                      totalOutputTokens >= 1000
                        ? `${(totalOutputTokens / 1000).toFixed(1)}k`
                        : totalOutputTokens,
                  }),
                ],
                ["observedPeak", rateText(samples.length || history.peak > 0 ? history.peak : null)],
                ...(thinkingShare !== null ? [["thinkingShare", thinkingShare]] : []),
              ].map(([key, value]) => (
                <View style={thinkingShare !== null ? styles.metricCompact : styles.metric} key={key}>
                  <Text style={styles.label}>{t(`session.screen.${key}`)}</Text>
                  <Text style={styles.detail}>{value}</Text>
                </View>
              ))}
            </View>
          </>
        ) : null}
        {hintText ? (
          <Text
            ref={enabled ? undefined : cardFocusTarget}
            style={styles.hint}
          >
            {hintText}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
  return (
    <View
      ref={anchorRef}
      collapsable={false}
      style={[styles.anchor, inline && styles.inlineAnchor]}
      onLayout={measureAnchor}
    >
      <Pressable
        ref={triggerRef}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={tokenCountHint}
        accessibilityState={{ expanded: mode !== "closed" }}
        testID="session.tokenRate.trigger"
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed]}
        onPressIn={(event) => {
          measureAnchor();
          longPressed.current = false;
          touchStart.current = {
            x: event.nativeEvent.pageX,
            y: event.nativeEvent.pageY,
          };
        }}
        onLongPress={() => {
          if (!touchStart.current) return;
          longPressed.current = true;
          setMode("held");
        }}
        onPress={(event) => {
          if (longPressed.current || (!touchStart.current && event.nativeEvent.identifier != null)) return;
          if (mode === "pinned") {
            setMode("closed");
            return;
          }
          measureAnchor();
          setMode("pinned");
        }}
        onPressOut={() =>
          setMode((value) => (value === "held" ? "closed" : value))
        }
        onTouchCancel={() =>
          setMode((value) => (value === "held" ? "closed" : value))
        }
        onTouchMove={(event) => {
          const start = touchStart.current;
          if (
            start &&
            Math.hypot(
              event.nativeEvent.pageX - start.x,
              event.nativeEvent.pageY - start.y,
            ) > 8
          ) {
            longPressed.current = true;
          }
        }}
      >
        {children}
      </Pressable>
      {mode !== "closed" && <RootOverlay>{card}</RootOverlay>}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    inlineAnchor: { flexShrink: 1, minWidth: 0 },
    anchor: { position: "relative", flexShrink: 0 },
    trigger: {
      minHeight: 44,
      minWidth: 44,
      justifyContent: "center",
      borderRadius: radius.pill,
    },
    pressed: { opacity: 0.72 },
    card: {
      position: "absolute",
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radius.container,
      overflow: "hidden",
    },
    cardContent: {
      padding: spacing.md,
      gap: spacing.md,
    },
    top: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    metricsSpread: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: spacing.sm,
    },
    metric: { flex: 1, gap: spacing.xs },
    metricCompact: { flexShrink: 1, gap: spacing.xs },
    label: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    value: {
      color: colors.textPrimary,
      fontSize: typeScale.headline,
      lineHeight: lineHeight.headline,
      fontWeight: fontWeight.medium,
      fontVariant: ["tabular-nums"],
    },
    detail: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      fontVariant: ["tabular-nums"],
    },
    hint: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
  });
