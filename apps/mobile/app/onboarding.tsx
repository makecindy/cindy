import { ChevronRight, Moon, Sun } from "lucide-react-native";
import { Redirect, Stack, useRouter } from "expo-router";
import {
  Animated,
  Image,
  PanResponder,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Text } from "@/components/AppText";
import { useAuth } from "@/auth/AuthContext";
import {
  completeMobileOnboarding,
  useMobileOnboardingState,
} from "@/onboarding/mobileOnboardingStore";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  typeScale,
  useTheme,
  type ThemeColors,
} from "@/theme";

const LIGHT_POSTERS = [
  require("../assets/onboarding/poster-1.png") as number,
  require("../assets/onboarding/poster-2.png") as number,
  require("../assets/onboarding/poster-3.png") as number,
  require("../assets/onboarding/poster-4.png") as number,
];
const DARK_POSTERS = [
  require("../assets/onboarding/poster-1-dark.png") as number,
  require("../assets/onboarding/poster-2-dark.png") as number,
  require("../assets/onboarding/poster-3-dark.png") as number,
  require("../assets/onboarding/poster-4-dark.png") as number,
];
const LIGHT_WORDMARK =
  require("../assets/onboarding/cindy-standard-black.png") as number;
const DARK_WORDMARK =
  require("../assets/onboarding/cindy-standard-white.png") as number;
const PAGE_COUNT = 4;

interface OnboardingPage {
  title: string;
  description: string;
}

export default function OnboardingScreen() {
  const { t } = useTranslation();
  const { colors, mode, setPreference } = useTheme();
  const { user } = useAuth();
  const router = useRouter();
  const accountId = user?.id ?? null;
  const onboardingState = useMobileOnboardingState(accountId);
  const { width, height } = useWindowDimensions();
  const translateX = useRef(new Animated.Value(0)).current;
  const activePageRef = useRef(0);
  const pageWidthRef = useRef(width);
  const demoTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [activePage, setActivePage] = useState(0);
  const [demoPlaying, setDemoPlaying] = useState(false);

  const pages = useMemo<OnboardingPage[]>(
    () => [
      {
        title: t("onboarding.cindy3d.pages.welcome.title"),
        description: t("onboarding.cindy3d.pages.welcome.description"),
      },
      {
        title: t("onboarding.cindy3d.pages.team.title"),
        description: t("onboarding.cindy3d.pages.team.description"),
      },
      {
        title: t("onboarding.cindy3d.pages.remote.title"),
        description: t("onboarding.cindy3d.pages.remote.description"),
      },
      {
        title: t("onboarding.cindy3d.pages.game.title"),
        description: t("onboarding.cindy3d.pages.game.description"),
      },
    ],
    [t],
  );

  const styles = useMemo(
    () =>
      makeStyles({
        colors,
        width,
        height,
      }),
    [colors, height, width],
  );

  const stopDemo = useCallback(() => {
    if (demoTimerRef.current !== null) {
      clearInterval(demoTimerRef.current);
      demoTimerRef.current = null;
    }
    setDemoPlaying(false);
  }, []);

  const animateTo = useCallback(
    (requested: number, preserveDemo = false) => {
      const next = Math.max(0, Math.min(requested, pages.length - 1));
      if (!preserveDemo) stopDemo();
      activePageRef.current = next;
      setActivePage(next);
      Animated.spring(translateX, {
        toValue: -next * pageWidthRef.current,
        damping: 24,
        stiffness: 210,
        mass: 0.78,
        useNativeDriver: true,
      }).start();
    },
    [pages.length, stopDemo, translateX],
  );

  const startDemo = useCallback(() => {
    if (activePageRef.current >= pages.length - 1) return;
    stopDemo();
    setDemoPlaying(true);
    let next = activePageRef.current;
    demoTimerRef.current = setInterval(() => {
      next += 1;
      if (next >= pages.length) {
        stopDemo();
        return;
      }
      animateTo(next, true);
    }, 1900);
  }, [animateTo, pages.length, stopDemo]);

  const finish = useCallback(async () => {
    if (!accountId) return;
    stopDemo();
    await completeMobileOnboarding(accountId);
    router.replace("/");
  }, [accountId, router, stopDemo]);

  useEffect(() => {
    pageWidthRef.current = width;
    translateX.setValue(-activePageRef.current * width);
  }, [translateX, width]);

  useEffect(() => () => stopDemo(), [stopDemo]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.abs(gesture.dx) > Math.abs(gesture.dy) &&
          Math.abs(gesture.dx) > 8,
        onPanResponderGrant: () => {
          stopDemo();
          translateX.stopAnimation();
        },
        onPanResponderMove: (_, gesture) => {
          const minTranslateX = -(pages.length - 1) * width;
          const requestedTranslateX =
            -activePageRef.current * width + gesture.dx;
          translateX.setValue(
            Math.max(minTranslateX, Math.min(0, requestedTranslateX)),
          );
        },
        onPanResponderRelease: (_, gesture) => {
          const threshold = width * 0.18;
          if (Math.abs(gesture.dx) > threshold) {
            animateTo(activePageRef.current + (gesture.dx < 0 ? 1 : -1));
          } else {
            animateTo(activePageRef.current);
          }
        },
        onPanResponderTerminate: () => animateTo(activePageRef.current),
      }),
    [animateTo, stopDemo, translateX, width],
  );

  if (onboardingState === "loading") return null;
  if (onboardingState !== "eligible" || !accountId)
    return <Redirect href="/" />;

  const posters = mode === "dark" ? DARK_POSTERS : LIGHT_POSTERS;
  const isLastPage = activePage === pages.length - 1;
  const buttonLabel = t(
    isLastPage ? "onboarding.cindy3d.start" : "onboarding.cindy3d.next",
  );
  const demoDisabled = isLastPage && !demoPlaying;

  return (
    <SafeAreaView style={styles.safe} edges={["top", "bottom"]}>
      <Stack.Screen
        options={{
          headerShown: false,
          gestureEnabled: false,
          animation: "none",
        }}
      />
      <View style={styles.root}>
        <View style={styles.header}>
          <Image
            source={mode === "dark" ? DARK_WORDMARK : LIGHT_WORDMARK}
            style={styles.wordmark}
            resizeMode="contain"
            accessibilityLabel="Cindy"
          />
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(
                mode === "dark"
                  ? "onboarding.cindy3d.themeToLight"
                  : "onboarding.cindy3d.themeToDark",
              )}
              onPress={() => {
                void setPreference(mode === "dark" ? "light" : "dark");
              }}
              style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
            >
              <View style={styles.iconButton}>
                {mode === "dark" ? (
                  <Sun
                    size={iconSize.md}
                    color={styles.icon.color}
                    strokeWidth={iconStroke.regular}
                  />
                ) : (
                  <Moon
                    size={iconSize.md}
                    color={styles.icon.color}
                    strokeWidth={iconStroke.regular}
                  />
                )}
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("onboarding.cindy3d.skip")}
              onPress={() => {
                void finish();
              }}
              style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
            >
              <View style={styles.skipButton}>
                <Text style={styles.skipText}>
                  {t("onboarding.cindy3d.skip")}
                </Text>
              </View>
            </Pressable>
          </View>
        </View>

        <View style={styles.stage} {...panResponder.panHandlers}>
          <Animated.View
            style={[
              styles.pages,
              { width: width * pages.length, transform: [{ translateX }] },
            ]}
          >
            {pages.map((page, index) => (
              <View key={page.title} style={[styles.page, { width }]}>
                <View style={styles.media}>
                  <View style={styles.glow} />
                  <Image
                    source={posters[index]}
                    style={styles.poster}
                    resizeMode="contain"
                    accessible
                    accessibilityLabel={page.title}
                  />
                </View>
                <View style={styles.caption}>
                  <Text style={styles.title}>{page.title}</Text>
                  <Text style={styles.description}>{page.description}</Text>
                </View>
              </View>
            ))}
          </Animated.View>
        </View>

        <View
          style={styles.dots}
          accessibilityRole="tablist"
          accessibilityLabel={t("onboarding.cindy3d.pagesLabel")}
        >
          {pages.map((page, index) => (
            <Pressable
              key={page.title}
              accessibilityRole="tab"
              accessibilityState={{ selected: activePage === index }}
              accessibilityLabel={t("onboarding.cindy3d.pageLabel", {
                page: index + 1,
                title: page.title,
              })}
              onPress={() => animateTo(index)}
              style={({ pressed }) => [
                styles.dotHit,
                pressed && styles.pressed,
              ]}
            >
              <View
                style={[styles.dot, activePage === index && styles.dotActive]}
              />
            </Pressable>
          ))}
        </View>

        <View style={styles.footer}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              if (isLastPage) void finish();
              else animateTo(activePage + 1);
            }}
            style={({ pressed }) => [
              styles.primaryButton,
              pressed && styles.primaryPressed,
            ]}
          >
            <Text style={styles.primaryText}>{buttonLabel}</Text>
            {!isLastPage && (
              <ChevronRight
                size={iconSize.lg}
                color={styles.primaryText.color}
                strokeWidth={iconStroke.regular}
              />
            )}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: demoDisabled }}
            accessibilityLabel={t(
              demoPlaying
                ? "onboarding.cindy3d.stopDemo"
                : "onboarding.cindy3d.demo",
            )}
            disabled={demoDisabled}
            onPress={demoPlaying ? stopDemo : startDemo}
            style={({ pressed }) => [
              styles.demoButton,
              demoDisabled && styles.demoDisabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.demoText}>
              {t(
                demoPlaying
                  ? "onboarding.cindy3d.stopDemo"
                  : "onboarding.cindy3d.demo",
              )}
            </Text>
          </Pressable>
        </View>
      </View>
    </SafeAreaView>
  );
}

function makeStyles({
  colors,
  width,
  height,
}: {
  colors: ThemeColors;
  width: number;
  height: number;
}) {
  const pad = Math.min(32, Math.max(20, width * 0.065));
  const compact = height < 740;

  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: colors.surface },
    root: { flex: 1, backgroundColor: colors.surface, overflow: "hidden" },
    header: {
      alignItems: "center",
      flexDirection: "row",
      justifyContent: "space-between",
      minHeight: compact ? 54 : 64,
      paddingHorizontal: pad,
    },
    wordmark: { height: compact ? 22 : 25, width: compact ? 70 : 79 },
    headerActions: { alignItems: "center", flexDirection: "row", gap: 4.5 },
    hit: {
      alignItems: "center",
      justifyContent: "center",
      minHeight: 44,
      minWidth: 44,
    },
    iconButton: {
      alignItems: "center",
      backgroundColor: colors.surfaceTranslucent,
      borderColor: colors.borderTranslucent,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: 35,
      justifyContent: "center",
      width: 35,
    },
    icon: { color: colors.textPrimary },
    skipButton: {
      alignItems: "center",
      backgroundColor: colors.surfaceTranslucent,
      borderColor: colors.borderTranslucent,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: 35,
      justifyContent: "center",
      minWidth: 62,
      paddingHorizontal: 15,
    },
    skipText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    stage: { flex: 1, overflow: "hidden" },
    pages: { flexDirection: "row", height: "100%" },
    page: { alignItems: "center", height: "100%", paddingHorizontal: pad },
    media: {
      alignItems: "center",
      height: Math.min(compact ? 285 : 340, Math.max(245, height * 0.4)),
      justifyContent: "center",
      overflow: "hidden",
      width: "100%",
    },
    glow: {
      backgroundColor: colors.taskTagBlue,
      borderRadius: radius.pill,
      height: Math.min(330, width * 0.82),
      opacity: 0.62,
      position: "absolute",
      width: Math.min(330, width * 0.82),
    },
    poster: { height: width * 0.64, width: width * 1.28 },
    caption: {
      alignItems: "center",
      flex: 1,
      justifyContent: "center",
      maxWidth: 360,
      paddingBottom: compact ? 8 : 20,
      paddingTop: 2,
    },
    title: {
      color: colors.textPrimary,
      fontSize: compact ? typeScale.headline : typeScale.largeTitle,
      fontWeight: fontWeight.bold,
      letterSpacing: -0.8,
      lineHeight: compact ? lineHeight.headline : lineHeight.largeTitle,
      textAlign: "center",
    },
    description: {
      color: colors.textSecondary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
      lineHeight: compact ? lineHeight.body : lineHeight.bodyRelaxed,
      marginTop: compact ? 8 : 11,
      textAlign: "center",
    },
    dots: {
      alignItems: "center",
      flexDirection: "row",
      height: compact ? 47 : 60,
      justifyContent: "center",
    },
    dotHit: {
      alignItems: "center",
      height: 44,
      justifyContent: "center",
      paddingHorizontal: 5,
      width: 44,
    },
    dot: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 7,
      width: 7,
    },
    dotActive: { backgroundColor: colors.brandSplashBackground, width: 22 },
    footer: { paddingBottom: 8, paddingHorizontal: pad },
    primaryButton: {
      alignItems: "center",
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      flexDirection: "row",
      gap: 8,
      height: compact ? 49 : 54,
      justifyContent: "center",
    },
    primaryPressed: { opacity: 0.82 },
    primaryText: {
      color: colors.ctaText,
      fontSize: typeScale.body,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.body,
    },
    demoButton: {
      alignItems: "center",
      height: compact ? 45 : 54,
      justifyContent: "center",
    },
    demoDisabled: { opacity: 0.5 },
    demoText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    pressed: { opacity: 0.66 },
  });
}
