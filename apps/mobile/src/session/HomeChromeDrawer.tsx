import { boostAndroidWindowFrameRate } from '@/platform/androidFrameRate';
import type { ViewInstance } from 'react-native';
import { Building2, LogOut, Monitor, Plug, Search, Settings, Timer, UsersRound } from 'lucide-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  DeviceEventEmitter,
  findNodeHandle,
  Image,
  Modal,
  ScrollView,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  runOnUI,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { FullWindowOverlay } from "react-native-screens";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import { MobileUserAvatar } from "@/components/MobileUserAvatar";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "@/platform/gestureHandler";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import { useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  mobileDrawerSpring,
  motionDuration,
  motionEasing,
  radius,
  spacing,
  typeScale,
} from "@/theme/tokens";

import { PluginMenuUnreadDot } from '@/plugins/PluginMenuUnreadDot';
import type { TestFlightUpdateTarget } from '@/update/testFlightUpdate';
import {
  shouldShowTestFlightDrawerCard,
  useTestFlightUpdateState,
} from '@/update/testFlightUpdateStore';
import { TestFlightSettingsUpdateDot } from '@/update/TestFlightUpdateIndicators';
import { TestFlightUpdateDrawerCard } from '@/update/TestFlightUpdateDrawerCard';
import { DrawerEntranceSettledContext } from './drawerEntranceContext';
import { confirmLogout } from './confirmLogout';

const DRAWER_CLOSE_DISTANCE_RATIO = 1 / 3;
const DRAWER_CLOSE_VELOCITY = -800;
const DRAWER_MAX_WIDTH = 320;
const DRAWER_WIDTH_RATIO = 0.82;

export function HomeChromeDrawer({
  accountAvatar,
  footer,
  closeInstant = false,
  onClose,
  onClosed,
  onOpenSearch,
  onOpenAccounts,
  onOpenAutomations,
  onOpenDevices,
  onOpenPlugins,
  onOpenSettings,
  onOpenTestFlightUpdate,
  onLogout,
  hasRunningTasks = false,
  loggingOut = false,
  open,
  user,
}: {
  accountAvatar?: React.ReactNode;
  closeInstant?: boolean;
  footer?: React.ReactNode;
  onClose(): void;
  onClosed?(): void;
  onOpenSearch(): void;
  onOpenAccounts(): void;
  onOpenAutomations?(): void;
  onOpenDevices(): void;
  onOpenPlugins?(): void;
  onOpenSettings(): void;
  onOpenTestFlightUpdate?(target: TestFlightUpdateTarget): void;
  onLogout(): void;
  hasRunningTasks?: boolean;
  loggingOut?: boolean;
  open: boolean;
  user: {
    avatar: string | null;
    email: string | null;
    membershipKind: 'personal' | 'org';
    name: string;
    orgLogoUrl: string | null;
    orgName: string | null;
  } | null;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const reduceMotion = useReduceMotionEnabled();
  const panelWidth = Math.max(
    1,
    Math.min(DRAWER_MAX_WIDTH, Math.round(screenWidth * DRAWER_WIDTH_RATIO)) +
      insets.left,
  );

  const [mounted, setMounted] = useState(open);
  const [panelReady, setPanelReady] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const progress = useSharedValue(0);
  const dragStartProgress = useSharedValue(0);
  const dragging = useSharedValue(false);
  const gestureClosing = useSharedValue(false);
  const targetOpen = useSharedValue(open);

  const [openSettled, setOpenSettled] = useState(!open || reduceMotion !== false);
  const markOpenSettled = useCallback(() => {
    if (openRef.current) setOpenSettled(true);
  }, []);
  useEffect(() => {
    if (open) setOpenSettled(reduceMotion !== false);
  }, [open, reduceMotion]);

  const finishClose = useCallback(() => {
    if (openRef.current) return;
    setMounted(false);
    setPanelReady(false);
  }, []);
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasMountedRef = useRef(mounted);
  useEffect(() => {
    const wasMounted = wasMountedRef.current;
    wasMountedRef.current = mounted;
    if (!wasMounted || mounted) return;
    onClosedRef.current?.();
  }, [mounted]);

  const settingsButtonRef = useRef<ViewInstance>(null);
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      const node = findNodeHandle(settingsButtonRef.current);
      if (node != null) AccessibilityInfo.setAccessibilityFocus(node);
    }, motionDuration.enter);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (open && !mounted) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    if (open && !panelReady) return;
    runOnUI((opening: boolean, animate: boolean, instant: boolean) => {
      "worklet";
      targetOpen.value = opening;
      if (!opening && gestureClosing.value && !instant && animate) {
        return;
      }
      gestureClosing.value = false;
      cancelAnimation(progress);
      if (!animate || (!opening && instant)) {
        progress.value = opening ? 1 : 0;
        if (opening) runOnJS(markOpenSettled)();
        else runOnJS(finishClose)();
        return;
      }
      progress.value = opening
        ? withSpring(1, mobileDrawerSpring, (finished) => {
          if (finished && opening) runOnJS(markOpenSettled)();
        })
        : withTiming(
          0,
          {
            duration: motionDuration.exit,
            easing: Easing.bezier(...motionEasing.in),
          },
          (finished) => {
            if (finished && !opening) runOnJS(finishClose)();
          },
        );
    })(open, reduceMotion === false, closeInstant);
  }, [closeInstant, finishClose, gestureClosing, markOpenSettled, mounted, open, panelReady, progress, reduceMotion, targetOpen]);

  const requestClose = useCallback(() => {
    if (openRef.current) {
      onClose();
      return;
    }
    DeviceEventEmitter.emit("hardwareBackPress");
  }, [onClose]);

  const closeFromGesture = useCallback(() => onClose(), [onClose]);
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(open)
        .activeOffsetX(-16)
        .failOffsetX(16)
        .failOffsetY([-16, 16])
        .onStart(() => {
          "worklet";
          gestureClosing.value = false;
          cancelAnimation(progress);
          dragging.value = true;
          dragStartProgress.value = progress.value;
        })
        .onUpdate((event) => {
          "worklet";
          progress.value = Math.max(0, Math.min(1,
            dragStartProgress.value + event.translationX / panelWidth,
          ));
        })
        .onEnd((event) => {
          "worklet";
          const shouldClose =
            progress.value < 1 - DRAWER_CLOSE_DISTANCE_RATIO ||
            event.velocityX < DRAWER_CLOSE_VELOCITY;
          const releaseVelocity = event.velocityX / panelWidth;
          if (shouldClose) {
            if (reduceMotion === false) {
              gestureClosing.value = true;
              progress.value = withSpring(
                0,
                { ...mobileDrawerSpring, velocity: releaseVelocity },
                (finished) => {
                  gestureClosing.value = false;
                  if (finished) runOnJS(finishClose)();
                },
              );
            }
            runOnJS(closeFromGesture)();
          } else {
            progress.value = reduceMotion === false
              ? withSpring(1, { ...mobileDrawerSpring, velocity: releaseVelocity }, (finished) => {
                if (finished) runOnJS(markOpenSettled)();
              })
              : 1;
          }
        })
        .onFinalize((_event, success) => {
          "worklet";
          const wasDragging = dragging.value;
          dragging.value = false;
          if (success || !wasDragging || !targetOpen.value || gestureClosing.value) return;
          progress.value = reduceMotion === false
            ? withSpring(1, mobileDrawerSpring, (finished) => {
              if (finished) runOnJS(markOpenSettled)();
            })
            : 1;
        }),
    [closeFromGesture, dragging, dragStartProgress, finishClose, gestureClosing, markOpenSettled, open, panelWidth, progress, reduceMotion, targetOpen],
  );

  const scrimStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
  }));
  const panelStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: (progress.value - 1) * panelWidth,
      },
    ],
  }));

  const openSettingsImmediately = useCallback(() => {
    onOpenSettings();
  }, [onOpenSettings]);
  const handleOpenTestFlightUpdate = useCallback(
    (target: TestFlightUpdateTarget) => {
      onOpenTestFlightUpdate?.(target);
    },
    [onOpenTestFlightUpdate],
  );
  const showTestFlightCard = shouldShowTestFlightDrawerCard(useTestFlightUpdateState());

  const accountName = user?.name.trim() || user?.email?.trim() || t('settings.header.notSignedIn');
  const isOrg = user?.membershipKind === 'org';
  const accountEmail = user?.email?.trim();
  const orgName = isOrg ? user?.orgName?.trim() : null;
  const requestLogout = () => {
    if (loggingOut) return;
    confirmLogout(t, hasRunningTasks, onLogout);
  };

  if (!mounted) return null;

  const overlay = (
    <View
      accessibilityViewIsModal={open}
      accessibilityElementsHidden={!open}
      importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
      pointerEvents={open ? 'auto' : 'none'}
      style={styles.overlay}
      testID="home.chromeDrawer"
    >
      <Animated.View style={[styles.scrim, scrimStyle]}>
        <Pressable
          accessibilityLabel={t("devices.list.a11y.closeMenu")}
          accessibilityRole="button"
          onPress={onClose}
          style={styles.scrimPressable}
          testID="home.chromeMenu.backdrop"
        />
      </Animated.View>
      <GestureDetector gesture={panGesture}>
        <Animated.View
          style={[
            styles.panel,
            { width: panelWidth },
            panelStyle,
          ]}
          testID="home.chromeMenu.panel"
          onLayout={() => setPanelReady(true)}
        >
          <View style={[styles.panelContent, {
            paddingBottom: insets.bottom,
            paddingLeft: insets.left,
            paddingTop: insets.top + spacing.xl,
          }]}>
            <ScrollView contentContainerStyle={{ flexGrow: 1 }} showsVerticalScrollIndicator={false}>
            <View style={styles.accountRow} testID="home.chromeDrawer.account">
              {accountAvatar ?? <MobileUserAvatar imageUrl={user?.avatar} name={accountName} />}
              <View style={styles.accountTexts}>
                <Text numberOfLines={1} style={styles.accountName}>{accountName}</Text>
                {accountEmail && accountEmail !== accountName ? (
                  <Text numberOfLines={1} style={styles.accountEmail}>{accountEmail}</Text>
                ) : null}
                {orgName ? (
                  <View style={styles.organizationRow}>
                    {user?.orgLogoUrl ? (
                      <Image source={{ uri: user.orgLogoUrl }} style={styles.organizationLogo} />
                    ) : (
                      <Building2 color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                    )}
                    <Text numberOfLines={1} style={styles.organizationName}>{orgName}</Text>
                  </View>
                ) : null}
              </View>
            </View>

            <View style={styles.divider} />

            <Pressable
              accessibilityLabel={t("devices.list.a11y.openSearch")}
              accessibilityRole="button"
              onPress={onOpenSearch}
              style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]}
              testID="home.chromeDrawer.search"
            >
              <Search
                color={colors.textSecondary}
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
              />
              <Text numberOfLines={1} style={styles.menuLabel}>
                {t("devices.list.menu.search")}
              </Text>
            </Pressable>

            {onOpenAutomations ? (
              <Pressable
                accessibilityLabel={t('automations.title')}
                accessibilityRole="button"
                onPress={onOpenAutomations}
                style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]}
                testID="home.chromeDrawer.automations"
              >
                <Timer color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                <Text numberOfLines={1} style={styles.menuLabel}>{t('automations.title')}</Text>
              </Pressable>
            ) : null}

            {onOpenPlugins ? <Pressable accessibilityRole="button" accessibilityLabel={t('plugins.title')}
              onPress={onOpenPlugins} style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]} testID="home.chromeDrawer.plugins">
              <Plug color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text numberOfLines={1} style={styles.menuLabel}>{t('plugins.title')}</Text>
              <PluginMenuUnreadDot active={open} />
            </Pressable> : null}

            <Pressable
              accessibilityLabel={t('devices.management.title')}
              accessibilityRole="button"
              onPress={onOpenDevices}
              style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]}
              testID="home.chromeDrawer.devices"
            >
              <Monitor color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text numberOfLines={1} style={styles.menuLabel}>{t('devices.management.title')}</Text>
            </Pressable>

            <Pressable
              accessibilityLabel={t("devices.list.a11y.openSettings")}
              accessibilityRole="button"
              onPress={openSettingsImmediately}
              ref={settingsButtonRef}
              style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]}
              testID="devices.settingsButton"
            >
              <Settings
                color={colors.textSecondary}
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
              />
              <Text numberOfLines={1} style={styles.menuLabel}>
                {t("devices.list.menu.settings")}
              </Text>
              <TestFlightSettingsUpdateDot />
            </Pressable>

            <Pressable
              accessibilityLabel={t('devices.list.accounts.title')}
              accessibilityRole="button"
              onPress={onOpenAccounts}
              style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]}
              testID="home.chromeDrawer.accounts"
            >
              <UsersRound color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text numberOfLines={1} style={styles.menuLabel}>{t('devices.list.accounts.title')}</Text>
            </Pressable>

            <View style={styles.menuDivider} />

            <Pressable
              accessibilityLabel={loggingOut
                ? t('settings.account.loggingOutAccessibility')
                : t('settings.account.logout')}
              accessibilityRole="button"
              accessibilityState={{ busy: loggingOut || undefined, disabled: loggingOut || undefined }}
              disabled={loggingOut}
              onPress={requestLogout}
              style={({ pressed }) => [
                styles.menuRow,
                pressed && styles.pressed,
              ]}
              testID="home.chromeDrawer.logout"
            >
              {loggingOut ? (
                <ActivityIndicator color={colors.destructive} size="small" />
              ) : (
                <>
                  <LogOut color={colors.destructive} size={iconSize.md} strokeWidth={iconStroke.regular} />
                  <Text numberOfLines={1} style={[styles.menuLabel, styles.dangerMenuLabel]}>
                    {t('settings.account.logout')}
                  </Text>
                </>
              )}
            </Pressable>
            {showTestFlightCard || footer ? (
              <View style={styles.footerStack}>
                <TestFlightUpdateDrawerCard onOpen={handleOpenTestFlightUpdate} />
                <DrawerEntranceSettledContext.Provider value={openSettled}>{footer}</DrawerEntranceSettledContext.Provider>
              </View>
            ) : null}
            </ScrollView>
          </View>
        </Animated.View>
      </GestureDetector>
    </View>
  );

  const content = (
    <GestureHandlerRootView style={styles.overlayHost}>
      {overlay}
    </GestureHandlerRootView>
  );

  if (Platform.OS === "ios") {
    return (
      <FullWindowOverlay unstable_accessibilityContainerViewIsModal>
        {content}
      </FullWindowOverlay>
    );
  }

  return (
    <Modal
      onShow={boostAndroidWindowFrameRate}
      animationType="none"
      navigationBarTranslucent
      onRequestClose={requestClose}
      statusBarTranslucent
      transparent
      visible
    >
      {content}
    </Modal>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    overlayHost: {
      flex: 1,
    },
    overlay: {
      ...StyleSheet.absoluteFill,
      zIndex: 40,
    },
    scrim: {
      ...StyleSheet.absoluteFill,
      backgroundColor: colors.overlay,
    },
    scrimPressable: {
      flex: 1,
    },
    panel: {
      backgroundColor: colors.surfaceElevated,
      borderTopRightRadius: radius.container,
      borderBottomRightRadius: radius.container,
      ...(Platform.OS === 'ios'
        ? { boxShadow: [{ offsetX: spacing.xs, offsetY: 0, blurRadius: spacing.xl, color: colors.homeDrawerShadow }] }
        : { borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.border, elevation: 8 }),
      bottom: 0,
      left: 0,
      position: "absolute",
      top: 0,
    },
    panelContent: {
      flex: 1,
      borderTopRightRadius: radius.container,
      borderBottomRightRadius: radius.container,
      overflow: "hidden",
    },
    accountRow: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.md,
      minHeight: 64,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    accountTexts: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    accountName: {
      color: colors.textPrimary,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.title,
    },
    accountEmail: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    organizationRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.xs,
    },
    organizationLogo: {
      width: iconSize.sm,
      height: iconSize.sm,
      borderRadius: radius.pill,
    },
    organizationName: {
      flexShrink: 1,
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    divider: {
      backgroundColor: colors.border,
      height: StyleSheet.hairlineWidth,
      marginHorizontal: spacing.lg,
    },
    menuDivider: {
      backgroundColor: colors.border,
      height: StyleSheet.hairlineWidth,
      marginHorizontal: spacing.lg,
      marginVertical: spacing.xs,
    },
    menuRow: {
      alignItems: "center",
      borderRadius: radius.container,
      flexDirection: "row",
      gap: spacing.md,
      marginHorizontal: spacing.sm,
      minHeight: 48,
      paddingHorizontal: spacing.md,
    },
    menuLabel: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
      minWidth: 0,
    },
    dangerMenuLabel: {
      color: colors.destructive,
    },
    footerStack: {
      gap: spacing.sm,
      marginTop: 'auto',
      padding: spacing.lg,
    },
    pressed: mobileInteractionStyles.pressed,
  });
